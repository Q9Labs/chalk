import { afterEach, describe, expect, it, vi } from "vitest";
import { recordingClient, recoverSocket, settle, stateWithPeer, wireSnapshot } from "../../tests/helpers/sync-v1";

// When Sync accepts a socket and then closes it (1012 while its database is overloaded), every client loops through
// connect, live, close. Resetting the backoff each time the socket went live kept the whole crowd redialing every
// 250 ms. Only a socket that stayed live for 10 s now resets it.
afterEach(() => vi.restoreAllMocks());

async function liveClient() {
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const harness = recordingClient();
  const initial = stateWithPeer("collaborator");
  const snapshot = await wireSnapshot(initial);
  const state = { ...initial, stateDigest: snapshot.state_digest };
  await harness.client.start();
  harness.sockets[0]!.open();
  await settle();
  await recoverSocket(harness.client, harness.sockets[0]!, state, snapshot, "snapshot");
  expect(harness.client.getSnapshot().connection.phase).toBe("live");
  return { ...harness, state, snapshot };
}

type Harness = Awaited<ReturnType<typeof liveClient>>;

async function closeLive(harness: Harness) {
  harness.sockets.at(-1)!.close(1012, "service restart");
  harness.clock.advance(0);
  await settle();
}

/** Milliseconds until the client dials its next socket. */
async function redialDelay(harness: Harness): Promise<number> {
  const dialed = harness.sockets.length;
  for (let elapsed = 1; elapsed <= 10000; elapsed += 1) {
    harness.clock.advance(1);
    if (harness.sockets.length > dialed) return elapsed;
  }
  throw new Error("the client never redialed");
}

async function goLive(harness: Harness) {
  const socket = harness.sockets.at(-1)!;
  socket.open();
  await settle();
  await recoverSocket(harness.client, socket, harness.state, harness.snapshot, "up_to_date");
  expect(harness.client.getSnapshot().connection.phase).toBe("live");
}

describe("V1SyncClient reconnect backoff", () => {
  it("redials fast after a socket that stayed live, as after a Sync deploy", async () => {
    const harness = await liveClient();
    harness.clock.advance(10000);
    await closeLive(harness);
    expect(await redialDelay(harness)).toBe(250);
  });

  it("keeps backing off when each socket closes soon after it went live", async () => {
    const harness = await liveClient();
    await closeLive(harness);
    const delays: number[] = [];
    for (let flap = 0; flap < 4; flap += 1) {
      delays.push(await redialDelay(harness));
      await goLive(harness);
      harness.clock.advance(1000);
      await closeLive(harness);
    }
    // The first socket also closed within 10 s, so even the first redial skips the fast 250 ms retries.
    expect(delays).toEqual([500, 1000, 2000, 4000]);
  });

  it("dials at once when told the way is clear, and leaves a dial that is under way alone", async () => {
    const harness = await liveClient();
    await closeLive(harness);
    harness.client.dialNow();
    expect(await redialDelay(harness)).toBe(1);
    const dialed = harness.sockets.length;
    harness.client.dialNow();
    harness.clock.advance(1);
    expect(harness.sockets.length).toBe(dialed);
    await goLive(harness);
  });
});
