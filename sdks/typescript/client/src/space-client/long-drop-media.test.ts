import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ConnectionSyncClient } from "../connection/dependencies";
import type { ConnectionMediaSnapshot } from "../media/plane";
import { stream, track } from "./capture.test.helpers";
import { ManualClock } from "../../tests/helpers/manual-clock";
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

// A tunnel outage takes Sync and the API together and leaves the sound alone. It outlasts the access grant, so the first
// renewed grant replaces the media connection, which is the client's own swap and not a person who went away.
it("keeps the microphone on after an outage that outlasts the access grant", async () => {
  const manual = new ManualClock();
  const clock = { now: () => Math.floor(now + manual.now()), setTimeout: (callback: () => void, ms: number) => manual.setTimeout(callback, ms), clearTimeout: (handle: unknown) => manual.clearTimeout(handle) };
  const platform = createCoreTestPlatform();
  const targets: boolean[] = [];
  let lastContact = 0;
  let down = false;
  let connection = 1;
  let redial = async () => {};
  const emitMedia = (phase: ConnectionMediaSnapshot["connection"]["phase"], callStats?: readonly { readonly window_ms: number }[]) => {
    const media = platform.media.getSnapshot();
    platform.media.emit({ ...media, connection: { ...media.connection, phase }, callStats: callStats as ConnectionMediaSnapshot["callStats"] });
  };
  let restarts = 0;
  const restart = async () => {
    restarts += 1;
    emitMedia("recovering");
    await Promise.resolve();
    emitMedia("live");
  };
  const media = platform.dependencies.createMediaClient(undefined as never);
  const client = createSpaceClientForPlatform(
    {
      space: "space-1",
      getAccess: async ({ replaceMediaConnection }) => {
        if (down) throw new Error("The access service is unreachable");
        if (replaceMediaConnection) connection += 1;
        const grant = opaqueAccessGrant(1, String(connection), `connection-${connection}`);
        const expires_at = new Date(clock.now() + 300_000).toISOString();
        return { ...grant, sync: { ...grant.sync, expires_at }, media: { ...grant.media, expires_at } };
      },
    },
    {
      ...platform,
      dependencies: {
        ...platform.dependencies,
        clock,
        mediaDevices: { ...platform.dependencies.mediaDevices, getUserMedia: async () => stream([track("audio")]) },
        createMediaClient: () => ({ ...media, restart }),
        createSyncClient: ({ token }) => {
          redial = async () => {
            await token();
            platform.emitSync({ ...platform.sync.getSnapshot(), connection: { phase: "live" } });
          };
          return {
            ...platform.sync,
            restartTransport: () => undefined,
            setMicrophoneEnabled: async (enabled) => {
              targets.push(enabled);
              return { operationId: "microphone", name: "set_microphone_enabled", serverOutcome: "satisfied", mediaPlaneOutcome: "satisfied" };
            },
            offReasonNegotiated: () => true,
            link: { proof: () => ({ wall: lastContact, mono: 0, suspends: 0 }), longSince: () => true },
          };
        },
      },
    },
  );
  const pass = async (windows: number) => {
    for (let second = 0; second < windows * 10; second += 1) {
      manual.advance(1000);
      if (second % 10 === 9 && platform.media.getSnapshot().connection.phase === "live") emitMedia("live", [{ window_ms: WINDOW_MS }]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
  try {
    await client.join({ microphone: true, camera: false });
    await pass(2);
    lastContact = clock.now();
    down = true;
    platform.emitSync({ ...platform.sync.getSnapshot(), connection: { phase: "connecting" } });
    await pass(36);
    expect(client.getSnapshot().connection.status).toBe("reconnecting");
    expect(restarts).toBe(0);
    targets.length = 0;
    down = false;
    await redial();
    await pass(4);
    expect(restarts).toBe(1);
    expect(client.getSnapshot().connection.status).toBe("live");
    expect(targets).not.toContain(false);
  } finally {
    client.dispose();
  }
});
