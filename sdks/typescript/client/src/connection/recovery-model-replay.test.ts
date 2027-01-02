import { Effect, Fiber } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixture, wait } from "../../tests/helpers/recovery-replay";

// Replays of the paths that tools/formal/client-recovery/ClientRecovery.tla finds or rules out, against the real
// lifecycle. Each test names its rule from that model. The tests marked "finding" replay a bug the model found;
// they fail on the code from before the fix.

vi.setConfig({ testTimeout: 30000 });
beforeEach(() => vi.stubGlobal("fetch", async () => new Response(null, { status: 204 })));
afterEach(() => vi.unstubAllGlobals());

describe("Leave is never undone by a late recovery (LeaveNotUndone)", () => {
  it("stays leaving when the quiet period of a recovery ends during Leave", async () => {
    const test = fixture();
    test.holdLeave();
    await test.run((lifecycle) =>
      Effect.gen(function* () {
        yield* wait(test.advance(1000));
        test.mediaPhase("failed");
        yield* wait(test.advance(100));
        const leaving = yield* Effect.forkChild(lifecycle.leave());
        yield* wait(test.advance(500));
        expect(lifecycle.getSnapshot().state).toBe("leaving");
        test.ackLeave();
        yield* Fiber.join(leaving);
        yield* wait(test.advance(90000));
        expect(lifecycle.getSnapshot().state).toBe("left");
        expect(test.calls.restart).toBe(0);
      }),
    );
  });
});

describe("A recovery cycle never abandons a pending recovery (NoAbandonedRecovery)", () => {
  it("restarts media that failed while the call was live", async () => {
    const test = fixture();
    test.restartRecoversMedia();
    await test.run((lifecycle) =>
      Effect.gen(function* () {
        yield* wait(test.advance(1000));
        test.mediaPhase("failed");
        yield* wait(test.advance(3000));
        expect(test.calls.restart).toBeGreaterThan(0);
        expect(lifecycle.getSnapshot().state).toBe("live");
      }),
    );
  });

  // Finding F1. The model finds it as RecoveryEnds failing when Sync dies for good (SyncMayDie).
  // Steps: Sync goes down and never returns; a media blip is reported after it.
  // `recover` must not overwrite a queued sync recovery with "media": a media plan never fails the Connection,
  // so both orders must fail with sync_recovery_exhausted once media is gone too.
  it("fails the Connection when Sync is gone for good and media goes before it, as it does in the other order", async () => {
    const test = fixture();
    await test.run((lifecycle) =>
      Effect.gen(function* () {
        yield* wait(test.advance(1000));
        test.loseSyncForGood();
        test.mediaPhase("recovering");
        yield* wait(test.advance(20));
        test.syncPhase("connecting");
        yield* wait(test.advance(130000));
        expect(lifecycle.getSnapshot()).toMatchObject({ state: "failed", failure: { code: "sync_recovery_exhausted" } });
      }),
    );
  });

  // A time-limit end that drops Sync: recovery cannot reconnect because the Episode is over. The call ends as ended,
  // not as "Connection lost".
  it.each(["ending", "ended"] as const)("ends the call when Sync is gone for good because the Episode is %s", async (episodeStatus) => {
    const test = fixture({ episodeStatus });
    await test.run((lifecycle) =>
      Effect.gen(function* () {
        yield* wait(test.advance(1000));
        test.loseSyncForGood();
        test.syncPhase("connecting");
        yield* wait(test.advance(130000));
        expect(lifecycle.getSnapshot()).toMatchObject({ state: "left", failure: null, episodeEnded: true });
      }),
    );
  });

  it("fails the Connection when media goes after Sync is gone for good (finding F1)", async () => {
    const test = fixture();
    await test.run((lifecycle) =>
      Effect.gen(function* () {
        yield* wait(test.advance(1000));
        test.loseSyncForGood();
        test.syncPhase("connecting");
        yield* wait(test.advance(20));
        test.mediaPhase("recovering");
        yield* wait(test.advance(130000));
        expect(lifecycle.getSnapshot()).toMatchObject({ state: "failed", failure: { code: "sync_recovery_exhausted" } });
      }),
    );
  });
});

describe("Leave stops recovery before it reaches for new connections (NoRestartWhileLeaving)", () => {
  // Finding F2. Steps: media is recovering, so a recovery attempt is waiting. You press Leave
  // and the Leave acknowledgement is slow. Media fails. Leave must end the waiting attempt, or its next round
  // would refresh access and restart media while the Connection is leaving.
  it("does not restart media while Leave waits for its acknowledgement (finding F2)", async () => {
    const test = fixture();
    test.holdLeave();
    await test.run((lifecycle) =>
      Effect.gen(function* () {
        yield* wait(test.advance(1000));
        test.mediaPhase("recovering");
        yield* wait(test.advance(1000));
        expect(lifecycle.getSnapshot().state).toBe("reconnecting");
        const leaving = yield* Effect.forkChild(lifecycle.leave());
        yield* wait(test.advance(100));
        expect(lifecycle.getSnapshot().state).toBe("leaving");
        const requestsBefore = test.calls.access;
        test.mediaPhase("failed");
        yield* wait(test.advance(10000));
        expect(lifecycle.getSnapshot().state).toBe("leaving");
        expect(test.calls.restart).toBe(0);
        expect(test.calls.access).toBe(requestsBefore);
        test.ackLeave();
        yield* Fiber.join(leaving);
      }),
    );
  });
});

describe("A final Sync frame ends the call at once (EndingIsFinal, RemovalReported)", () => {
  it.each(["participant_removed", "episode_ended"] as const)("leaves, reports the reason and never reconnects after %s", async (reason) => {
    const test = fixture();
    await test.run((lifecycle) =>
      Effect.gen(function* () {
        yield* wait(test.advance(1000));
        test.mediaPhase("failed");
        yield* wait(test.advance(300));
        test.syncPhase("terminal", reason);
        yield* wait(test.advance(100));
        expect(lifecycle.getSnapshot()).toMatchObject({ state: "left", removedByHost: reason === "participant_removed" });
        const created = test.calls.createSync;
        const restarted = test.calls.restart;
        yield* wait(test.advance(130000));
        expect(lifecycle.getSnapshot().state).toBe("left");
        expect(test.calls.restart).toBe(restarted);
        expect(test.calls.createSync).toBe(created);
      }),
    );
  });
});

describe("A refresh failure never leaves the client live on a dead grant (RevokedGrantNotLive, ExpiredGrantNotLive)", () => {
  it("fails the Connection when the refresh finds the access revoked", async () => {
    const test = fixture({ grantLifetimeMs: 120000, refresh: "invalid" });
    await test.run((lifecycle) =>
      Effect.gen(function* () {
        yield* wait(test.advance(130000));
        expect(lifecycle.getSnapshot().state).toBe("failed");
      }),
    );
  });

  // Finding F3. Steps: the refresh keeps failing with "unavailable" until the grant has run out. The refresh
  // must not retry with a back-off for ever when media is gone too and nothing carries the call.
  it("fails the Connection with a reason once the grant has run out, media is gone and the refresh keeps failing (finding F3)", async () => {
    const test = fixture({ grantLifetimeMs: 120000, refresh: "unavailable" });
    await test.run((lifecycle) =>
      Effect.gen(function* () {
        yield* wait(test.advance(1000));
        test.mediaPhase("failed");
        yield* wait(test.advance(300000));
        expect(lifecycle.getSnapshot()).toMatchObject({ state: "failed", failure: { code: "access_unavailable", recoverable: true } });
      }),
    );
  });
});

// docs/statecharts/3-network-drops/NetworkDrops.tla: the server holds a seat 120 s after its last lease renewal, so a Sync
// recovery that gave up sooner showed "Connection lost" and Rejoin while the seat was still held.
describe("Sync recovery outlasts the held seat (NoRejoinWhileSeatHeld)", () => {
  it.each([
    { name: "takes the student back when Sync returns 90 seconds into an outage", downMs: 90000, back: "live", end: { state: "live", failure: null } },
    { name: "shows the seat timed out, not Rejoin, when Sync returns after the server let the seat go", downMs: 121000, back: "terminal", end: { state: "left", timedOut: true } },
  ] as const)("$name", async ({ downMs, back, end }) => {
    const test = fixture();
    await test.run((lifecycle) =>
      Effect.gen(function* () {
        yield* wait(test.advance(1000));
        test.syncPhase("connecting");
        yield* wait(test.advance(downMs));
        expect(lifecycle.getSnapshot().state).toBe("reconnecting");
        test.syncPhase(back, back === "terminal" ? "participant_inactive" : undefined);
        yield* wait(test.advance(1000));
        expect(lifecycle.getSnapshot()).toMatchObject(end);
      }),
    );
  });
});

// Sync, the API or the tunnel can be away for minutes while the SFU keeps everyone's audio and video going.
