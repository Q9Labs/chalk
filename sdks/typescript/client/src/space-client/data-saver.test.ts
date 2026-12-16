import { expect, it, vi } from "vitest";
import type { CallStatsSample } from "../media/call-stats";
import type { DataSaverMode } from "../media/data-saver";
import { createCoreTestPlatform, opaqueAccessGrant } from "./core.test.helpers";
import { createSpaceClientForPlatform } from "./space-client";

function createClient() {
  const platform = createCoreTestPlatform();
  const modes: DataSaverMode[] = [];
  const media = platform.dependencies.createMediaClient({} as never);
  const client = createSpaceClientForPlatform({ space: "space-1", getAccess: async () => opaqueAccessGrant("test") }, { ...platform, dependencies: { ...platform.dependencies, createMediaClient: () => ({ ...media, setDataSaver: (mode: DataSaverMode) => void modes.push(mode) }) } });
  const history: CallStatsSample[] = [];
  // Each call closes one 10 s window; the link tracker needs two bad windows in a row before it calls the link weak.
  const window = (lossPct: number) => {
    history.push({ send_loss_pct: lossPct, recv_loss_pct: lossPct, rtt_ms: 80 } as CallStatsSample);
    platform.media.emit({ ...platform.media.getSnapshot(), callStats: [...history] });
  };
  return { client, modes, window };
}

it("offers Data Saver once the media link stays weak, and not again in the call after a dismissal", async () => {
  const { client, window } = createClient();
  try {
    await client.join({ microphone: false, camera: false });
    window(12);
    expect(client.getSnapshot().media.dataSaverSuggested).toBeFalsy();
    window(12);
    expect(client.getSnapshot().media).toMatchObject({ link: { tier: "weak", reason: "loss" }, dataSaverSuggested: true });

    client.media.dismissDataSaverSuggestion();
    expect(client.getSnapshot().media.dataSaverSuggested).toBeFalsy();
    window(12);
    window(12);
    expect(client.getSnapshot().media.dataSaverSuggested).toBeFalsy();
  } finally {
    client.dispose();
  }
});

it("hands the chosen mode to the media plane, from the join and from the call, and stops offering it", async () => {
  const { client, modes, window } = createClient();
  try {
    await client.join({ microphone: false, camera: false, dataSaver: "audio_only" });
    expect(client.getSnapshot().media.dataSaver).toBe("audio_only");
    await client.media.setDataSaver("off");
    window(12);
    window(12);
    // Joining with it on answered the offer for this call.
    expect(client.getSnapshot().media.dataSaverSuggested).toBeFalsy();
    await client.media.setDataSaver("low_video");
    expect(modes.at(0)).toBe("audio_only");
    expect(modes.slice(-2)).toEqual(["off", "low_video"]);
    expect(client.getSnapshot().media.dataSaver).toBe("low_video");
  } finally {
    client.dispose();
  }
});
