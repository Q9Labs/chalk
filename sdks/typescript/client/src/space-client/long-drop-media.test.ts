import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ConnectionSyncClient } from "../connection/dependencies";
import type { ConnectionMediaSnapshot } from "../media/plane";
import { stream, track } from "./capture.test.helpers";
import { createCoreTestPlatform, opaqueAccessGrant } from "./core.test.helpers";
import { createSpaceClientForPlatform } from "./space-client";

const WINDOW_MS = 10_000;
let now = 0;

beforeEach(() => {
  now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
});
afterEach(() => vi.restoreAllMocks());

type Drop = { readonly unmeasuredMs?: number; readonly windows: readonly number[]; readonly mediaPhase?: "recovering" };

/** Joins with the microphone on, loses Sync for longer than a proven-short drop while `drop` happens to media, and says if the microphone is still on. */
async function microphoneAfterLongDrop(drop: Drop): Promise<boolean> {
  const platform = createCoreTestPlatform();
  const targets: boolean[] = [];
  const setMicrophoneEnabled: ConnectionSyncClient["setMicrophoneEnabled"] = async (enabled) => {
    targets.push(enabled);
    return { operationId: "microphone", name: "set_microphone_enabled", serverOutcome: "satisfied", mediaPlaneOutcome: "satisfied" };
  };
  let lastContact = 0;
  const client = createSpaceClientForPlatform(
    { space: "space-1", getAccess: async () => opaqueAccessGrant("test") },
    {
      ...platform,
      dependencies: {
        ...platform.dependencies,
        mediaDevices: { ...platform.dependencies.mediaDevices, getUserMedia: async () => stream([track("audio")]) },
        createSyncClient: () => ({ ...platform.sync, setMicrophoneEnabled, offReasonNegotiated: () => true, link: { proof: () => ({ wall: lastContact, mono: 0, suspends: 0 }), longSince: () => true } }),
      },
    },
  );
  const emitMedia = (phase: ConnectionMediaSnapshot["connection"]["phase"], windowMs?: number) => {
    const media = platform.media.getSnapshot();
    platform.media.emit({ ...media, connection: { ...media.connection, phase }, ...(windowMs === undefined ? {} : { callStats: [{ window_ms: windowMs }] }) });
  };
  try {
    await client.join({ microphone: true, camera: false });
    now += WINDOW_MS;
    emitMedia("live", WINDOW_MS);
    lastContact = now;
    platform.emitSync({ ...platform.sync.getSnapshot(), connection: { phase: "recovering" } });
    await vi.waitFor(() => expect(client.getSnapshot().connection.status).toBe("reconnecting"));
    now += drop.unmeasuredMs ?? 0;
    for (const windowMs of drop.windows) {
      now += windowMs;
      emitMedia("live", windowMs);
    }
    if (drop.mediaPhase) {
      emitMedia(drop.mediaPhase);
      emitMedia("live");
    }
    targets.length = 0;
    platform.emitSync({ ...platform.sync.getSnapshot(), connection: { phase: "live" } });
    await vi.waitFor(() => expect(client.getSnapshot().connection.status).toBe("live"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    return !targets.includes(false);
  } finally {
    client.dispose();
  }
}

const AWAKE = Array.from({ length: 7 }, () => WINDOW_MS);

it("keeps the microphone on when sound never stopped while Sync was gone", async () => {
  expect(await microphoneAfterLongDrop({ windows: AWAKE })).toBe(true);
});

it.each<[string, Drop]>([
  ["the computer slept", { windows: [WINDOW_MS, 50_000, WINDOW_MS] }],
  ["the media connection was lost too", { windows: AWAKE, mediaPhase: "recovering" }],
  ["nothing measured the media connection", { windows: [], unmeasuredMs: 70_000 }],
])("turns the microphone off when %s", async (_case, drop) => {
  expect(await microphoneAfterLongDrop(drop)).toBe(false);
});
