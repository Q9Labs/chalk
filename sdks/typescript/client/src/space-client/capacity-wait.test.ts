import { expect, it } from "vitest";
import { CAPACITY_WAIT_BUDGET_MS } from "../access/capacity-wait";
import { createCoreTestPlatform, opaqueAccessGrant } from "./core.test.helpers";
import { createSpaceClientForPlatform } from "./space-client";
import type { ConnectionSlice } from "./types";

const waitForRoom = () => Response.json({ error: { code: "media.capacity_wait", message: "Room for this call is starting" } }, { status: 503, headers: { "Retry-After": "20" } });

/** A clock whose timers fire at once; time moves forward to when each timer that fires was due. */
function fastClock() {
  let now = Date.now();
  const waits: number[] = [];
  return {
    waits,
    clock: {
      now: () => now,
      setTimeout: (callback: () => void, ms: number) => {
        const due = now + ms;
        return globalThis.setTimeout(() => {
          now = Math.max(now, due);
          waits.push(ms);
          callback();
        }, 0);
      },
      clearTimeout: (handle: unknown) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
    },
  };
}

function waitingClient(answers: () => Response | ReturnType<typeof opaqueAccessGrant>) {
  const platform = createCoreTestPlatform();
  const time = fastClock();
  let asked = 0;
  const client = createSpaceClientForPlatform(
    {
      space: "space-1",
      getAccess: async () => {
        asked++;
        return answers();
      },
    },
    { ...platform, dependencies: { ...platform.dependencies, clock: time.clock } },
  );
  const seen: ConnectionSlice[] = [];
  client.subscribe(() => seen.push(client.getSnapshot().connection));
  return { client, seen, time, asked: () => asked };
}

it("keeps a join waiting calmly while room for the call starts, then joins on the new room", async () => {
  let refusals = 2;
  const { client, seen, time, asked } = waitingClient(() => (refusals-- > 0 ? waitForRoom() : opaqueAccessGrant("room")));
  try {
    await client.join({ microphone: false, camera: false });
    const waiting = seen.filter((connection) => connection.capacityWait);
    expect(waiting.length).toBeGreaterThan(0);
    expect(waiting.every((connection) => connection.status === "joining" && connection.lastError === null)).toBe(true);
    // A 20 s Retry-After waits 16 to 24 s, spread so a crowd refused together does not come back together.
    const roomWaits = time.waits.filter((ms) => ms >= 16000);
    expect(roomWaits).toHaveLength(2);
    expect(roomWaits.every((ms) => ms <= 24000)).toBe(true);
    expect(asked()).toBe(3);
    expect(client.getSnapshot().connection).toMatchObject({ status: "live", lastError: null });
    expect(client.getSnapshot().connection.capacityWait).toBeUndefined();
  } finally {
    client.dispose();
  }
});

it("gives up after about three minutes of waiting with a failure that says the call could not get ready", async () => {
  const { client, time, asked } = waitingClient(waitForRoom);
  try {
    await expect(client.join({ microphone: false, camera: false })).rejects.toBeDefined();
    const waited = time.waits.filter((ms) => ms >= 16000).reduce((total, ms) => total + ms, 0);
    expect(waited).toBeLessThanOrEqual(CAPACITY_WAIT_BUDGET_MS);
    expect(waited).toBeGreaterThan(CAPACITY_WAIT_BUDGET_MS - 24000);
    expect(asked()).toBeGreaterThan(6);
    expect(client.getSnapshot().connection).toMatchObject({ status: "failed", lastError: { message: "Your call could not get ready in time. Try again in a minute." } });
    expect(client.getSnapshot().connection.capacityWait).toBeUndefined();
  } finally {
    client.dispose();
  }
});

it("fails a join at once when the call is full, without asking for access again", async () => {
  const full = () => Response.json({ error: { code: "episode.participant_limit_reached", message: "This call is full" } }, { status: 409 });
  const { client, time, asked } = waitingClient(full);
  try {
    await expect(client.join({ microphone: false, camera: false })).rejects.toMatchObject({ code: "episode.participant_limit_reached", recoverable: false });
    expect(asked()).toBe(1);
    expect(time.waits.filter((ms) => ms >= 1000)).toEqual([]);
    expect(client.getSnapshot().connection).toMatchObject({ status: "failed", lastError: { code: "episode.participant_limit_reached" } });
  } finally {
    client.dispose();
  }
});
