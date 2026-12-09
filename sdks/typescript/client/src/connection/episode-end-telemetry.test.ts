// A call whose Episode ends closes its telemetry source then, not when the page or the client goes away. A participant who
// stays on the Episode-ended screen and then closes the tab would otherwise leave the source open (end_state NULL) for good.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SFUError } from "../media";
import { TelemetryOutbox } from "../telemetry/outbox";
import type { LedgerFrame, TelemetryPlatform } from "../telemetry/types";
import type { ConnectionDependencies, ConnectionMediaFactoryInput } from "./dependencies";
import { joinWithTerminalControl, terminalTestClient, terminalTestPlatform } from "../space-client/terminal.test.helpers";

beforeEach(() => vi.stubGlobal("fetch", async () => new Response(null, { status: 204 })));
afterEach(() => vi.unstubAllGlobals());

function recordingOutbox() {
  const frames: LedgerFrame[] = [];
  let mono = 1_000;
  let ids = 0;
  const platform: TelemetryPlatform = {
    now: () => mono,
    wall: () => 1_795_599_000_000 + mono,
    uuid: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`,
    online: () => true,
    hidden: () => false,
    subscribe: () => () => undefined,
    send: async (request) => {
      const frame: LedgerFrame = JSON.parse(request.body);
      frames.push(frame);
      mono += 50;
      return { status: 200, retryAfterMs: 0, acks: frame.events.map((event) => ({ from: event.seq, to: event.seq + 1 })), serverMs: 1_795_600_000_000 };
    },
  };
  const outbox = new TelemetryOutbox({ platform, endpoint: (tenantId) => `https://api.test/v1/tenants/${tenantId}/telemetry`, random: () => 0.5, liveSources: new Set(), build: { module: "sdk", env: "test", platform: "web" }, obsMode: "closed" });
  return { outbox, frames };
}

function callThatEnds(status: "ended" | "active") {
  const base = terminalTestPlatform();
  const telemetry = recordingOutbox();
  let onFailure: ConnectionMediaFactoryInput["onFailure"] = () => {};
  const platform = {
    ...base,
    dependencies: {
      ...base.dependencies,
      telemetry: telemetry.outbox,
      getEpisodeStatus: vi.fn<NonNullable<ConnectionDependencies["getEpisodeStatus"]>>().mockResolvedValue(status),
      createMediaClient: (input: ConnectionMediaFactoryInput) => {
        onFailure = input.onFailure;
        return base.dependencies.createMediaClient(input);
      },
    },
  };
  return { platform, telemetry, ...terminalTestClient(platform), revokeMedia: () => onFailure(new SFUError("Publications rejected", "signaling_failed", { status: 403 })) };
}

const closed = (frames: readonly LedgerFrame[]) => frames.filter((frame) => frame.end === "closed");

describe("telemetry when the Episode ends", () => {
  it("closes the source once the Episode has ended, while the client stays on the end screen", async () => {
    const test = callThatEnds("ended");
    try {
      await joinWithTerminalControl(test.client, test.platform);
      test.revokeMedia();
      await vi.waitFor(() => expect(test.client.getSnapshot().connection.status).toBe("left"));
      await vi.waitFor(() => expect(closed(test.telemetry.frames)).toHaveLength(1));
      const ended = test.telemetry.frames.flatMap((frame) => frame.events).filter((event) => event.name === "client.call_ended");
      expect(ended).toEqual([expect.objectContaining({ end_reason: "episode_ended" })]);
      // The end record goes out no later than the frame that closes the source.
      const endFrame = test.telemetry.frames.findIndex((frame) => frame.events.some((event) => event.name === "client.call_ended"));
      expect(endFrame).toBeGreaterThanOrEqual(0);
      expect(test.telemetry.frames.findIndex((frame) => frame.end === "closed")).toBeGreaterThanOrEqual(endFrame);
    } finally {
      test.client.dispose();
    }
  });

  it("keeps the source open after a connection loss, which the participant may still recover from", async () => {
    const test = callThatEnds("active");
    try {
      await joinWithTerminalControl(test.client, test.platform);
      test.revokeMedia();
      await vi.waitFor(() => expect(test.client.getSnapshot().connection.status).toBe("failed"));
      await test.telemetry.outbox.flush();
      expect(closed(test.telemetry.frames)).toEqual([]);
    } finally {
      test.client.dispose();
    }
  });
});
