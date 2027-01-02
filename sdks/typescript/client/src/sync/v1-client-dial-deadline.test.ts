import { afterEach, describe, expect, it, vi } from "vitest";
import { recordingClient, settle } from "../../tests/helpers/sync-v1";

// A Pakistan 3G/4G link can take 11 to 18 s to finish TLS and the WebSocket upgrade. A flat 10 s dial aborted every try before
// it opened, so a dial after one that timed out now gets 5 s more: 10 s, then 15 s, then 20 s.
afterEach(() => vi.restoreAllMocks());

type Harness = ReturnType<typeof recordingClient>;

async function started(options: Parameters<typeof recordingClient>[0] = {}): Promise<Harness> {
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const harness = recordingClient(options);
  await harness.client.start();
  await settle();
  expect(harness.sockets).toHaveLength(1);
  return harness;
}

/** Milliseconds the latest socket was allowed to dial before the client gave up on it. */
async function dialAllowance(harness: Harness): Promise<number> {
  const socket = harness.sockets.at(-1)!;
  const startedAt = harness.clock.now();
  while (socket.closeCalls.length === 0) {
    const due = harness.clock.nextDueAt();
    if (due === undefined) throw new Error("the dial never timed out");
    harness.clock.advance(due - harness.clock.now());
    await settle();
  }
  expect(socket.closeCalls).toEqual([{ code: expect.any(Number), reason: "WebSocket dial timeout" }]);
  const allowance = harness.clock.now() - startedAt;
  // The failure still names the dial and how long it ran, so a slow link reads differently from a dead one.
  expect(harness.client.getSnapshot().connection.connectFailure).toMatchObject({ stage: "upgrade", opened: false, attempt: harness.sockets.length, durationMs: allowance });
  return allowance;
}

async function redial(harness: Harness): Promise<void> {
  const dialed = harness.sockets.length;
  harness.clock.advance(250);
  await settle();
  expect(harness.sockets).toHaveLength(dialed + 1);
}

describe("V1SyncClient dial deadline", () => {
  it("allows 10 s, then 15 s, then 20 s for each dial that never opens", async () => {
    const harness = await started();
    const allowances: number[] = [];
    for (let dial = 0; dial < 4; dial += 1) {
      allowances.push(await dialAllowance(harness));
      await redial(harness);
    }
    expect(allowances).toEqual([10_000, 15_000, 20_000, 20_000]);
    expect(harness.client.getSnapshot().connection.dialTimeoutCount).toBe(4);
  });

  it("opens a 13 s upgrade on the second dial and an 18 s upgrade on the third instead of aborting at 10 s", async () => {
    for (const [upgradeMs, dials] of [
      [13_000, 2],
      [18_000, 3],
    ] as const) {
      const harness = await started();
      for (;;) {
        const socket = harness.sockets.at(-1)!;
        const openAt = harness.clock.now() + upgradeMs;
        while (harness.clock.now() < openAt && socket.closeCalls.length === 0) {
          const due = harness.clock.nextDueAt();
          harness.clock.advance(Math.min(due ?? openAt, openAt) - harness.clock.now());
          await settle();
        }
        if (socket.closeCalls.length === 0) {
          socket.open();
          await settle();
          break;
        }
        await redial(harness);
      }
      expect(harness.sockets).toHaveLength(dials);
      expect(
        harness.sockets
          .at(-1)!
          .frames()
          .map((frame) => frame.type),
      ).toContain("hello");
      harness.client.stop();
      vi.restoreAllMocks();
    }
  });

  it("starts over at 10 s once a socket opens, so a healthy link still fails fast on its next dead socket", async () => {
    const harness = await started();
    expect(await dialAllowance(harness)).toBe(10_000);
    await redial(harness);
    expect(await dialAllowance(harness)).toBe(15_000);
    await redial(harness);
    harness.sockets.at(-1)!.open();
    await settle();
    harness.sockets.at(-1)!.close(1012, "service restart");
    harness.clock.advance(0);
    await settle();
    const dialed = harness.sockets.length;
    while (harness.sockets.length === dialed) {
      harness.clock.advance(harness.clock.nextDueAt()! - harness.clock.now());
      await settle();
    }
    expect(await dialAllowance(harness)).toBe(10_000);
  });

  it("keeps an explicit dial allowance flat on every dial", async () => {
    const harness = await started({ dialTimeoutMs: 30_000 });
    expect(await dialAllowance(harness)).toBe(30_000);
    await redial(harness);
    expect(await dialAllowance(harness)).toBe(30_000);
  });

  it("says hello on the socket that opens as an outage ends, though the token fetch of that dial failed during it", async () => {
    let reachable = false;
    const harness = await started({ token: async () => (reachable ? "token" : Promise.reject(new Error("The access service is unreachable"))) });
    reachable = true;
    harness.sockets[0]!.open();
    await settle();
    expect(harness.sockets[0]!.closeCalls).toEqual([]);
    expect(harness.sockets[0]!.frames()).toMatchObject([{ type: "hello", token: "token" }]);
  });
});
