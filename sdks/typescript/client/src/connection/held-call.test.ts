import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixture, wait } from "../../tests/helpers/recovery-replay";

// Replays of HeldCallSurvives and the outage rules beside it in tools/formal/client-recovery/ClientRecovery.tla.

vi.setConfig({ testTimeout: 30000 });
beforeEach(() => vi.stubGlobal("fetch", async () => new Response(null, { status: 204 })));
afterEach(() => vi.unstubAllGlobals());

describe("Working media carries the call through an outage (HeldCallSurvives)", () => {
  const OUTAGE_MS = 300000;

  it("keeps the call while Sync is away, and is back within 20 seconds of Sync, well inside the held seat", async () => {
    const test = fixture();
    await test.run((lifecycle) =>
      Effect.gen(function* () {
        yield* wait(test.advance(1000));
        test.loseSyncForGood();
        test.syncPhase("connecting");
        yield* wait(test.advance(OUTAGE_MS));
        expect(lifecycle.getSnapshot()).toMatchObject({ state: "reconnecting", failure: null, connection: { media: "healthy" } });
        test.bringSyncBack();
        yield* wait(test.advance(20000));
        expect(lifecycle.getSnapshot()).toMatchObject({ state: "live", failure: null });
        expect(test.calls.restart).toBe(0);
      }),
    );
  });

  it("stays live while access cannot be renewed, then renews it", async () => {
    const test = fixture({ grantLifetimeMs: 120000, refresh: "unavailable" });
    test.restartRecoversMedia();
    await test.run((lifecycle) =>
      Effect.gen(function* () {
        yield* wait(test.advance(OUTAGE_MS));
        expect(lifecycle.getSnapshot()).toMatchObject({ state: "live", failure: null, connection: { media: "healthy" } });
        expect(test.calls.restart).toBe(0);
        const asked = test.calls.access;
        test.answerRefresh("ok");
        yield* wait(test.advance(20000));
        expect(test.calls.access).toBe(asked + 1);
        expect(lifecycle.getSnapshot()).toMatchObject({ state: "live", failure: null, connection: { media: "healthy" } });
      }),
    );
  });

  it("dials Sync as soon as renewed access replaces the media connection, so the others hear this person again", async () => {
    const test = fixture({ grantLifetimeMs: 120000, refresh: "unavailable" });
    test.restartRecoversMedia();
    await test.run((lifecycle) =>
      Effect.gen(function* () {
        yield* wait(test.advance(1000));
        test.loseSyncForGood();
        test.syncPhase("connecting");
        yield* wait(test.advance(OUTAGE_MS));
        expect(lifecycle.getSnapshot()).toMatchObject({ state: "reconnecting", failure: null, connection: { media: "healthy" } });
        test.syncAnswersDials();
        test.answerRefresh("replaced");
        yield* wait(test.advance(20000));
        expect(test.calls.restart).toBe(1);
        expect(lifecycle.getSnapshot()).toMatchObject({ state: "live", failure: null });
      }),
    );
  });

  it.each([
    { outage: "Sync", code: "sync_recovery_exhausted", grantLifetimeMs: 3600000 },
    { outage: "access", code: "access_unavailable", grantLifetimeMs: 120000 },
  ] as const)("survives a media blip during a $outage outage, and fails when media goes for good", async ({ outage, code, grantLifetimeMs }) => {
    const test = fixture({ grantLifetimeMs, refresh: "unavailable" });
    await test.run((lifecycle) =>
      Effect.gen(function* () {
        yield* wait(test.advance(1000));
        if (outage === "Sync") {
          test.loseSyncForGood();
          test.syncPhase("connecting");
        }
        yield* wait(test.advance(OUTAGE_MS));
        test.mediaPhase("recovering");
        yield* wait(test.advance(30000));
        test.mediaPhase("live");
        yield* wait(test.advance(100000));
        expect(lifecycle.getSnapshot()).toMatchObject({ state: outage === "Sync" ? "reconnecting" : "live", failure: null });
        test.mediaPhase("failed");
        yield* wait(test.advance(100000));
        expect(lifecycle.getSnapshot()).toMatchObject({ state: "failed", failure: { code, recoverable: true } });
      }),
    );
  });

  it("restarts media that fails while Sync is still away", async () => {
    const test = fixture();
    test.restartRecoversMedia();
    await test.run((lifecycle) =>
      Effect.gen(function* () {
        yield* wait(test.advance(1000));
        test.loseSyncForGood();
        test.syncPhase("connecting");
        yield* wait(test.advance(OUTAGE_MS));
        test.mediaPhase("failed");
        yield* wait(test.advance(100000));
        expect(test.calls.restart).toBe(1);
        expect(lifecycle.getSnapshot()).toMatchObject({ state: "reconnecting", connection: { media: "healthy" } });
      }),
    );
  });

  it.each(["participant_removed", "episode_ended"] as const)("ends the call at once when Sync returns with %s", async (reason) => {
    const test = fixture();
    await test.run((lifecycle) =>
      Effect.gen(function* () {
        yield* wait(test.advance(1000));
        test.syncPhase("connecting");
        yield* wait(test.advance(OUTAGE_MS));
        test.syncPhase("terminal", reason);
        yield* wait(test.advance(100));
        expect(lifecycle.getSnapshot()).toMatchObject({ state: "left", removedByHost: reason === "participant_removed" });
      }),
    );
  });

  it("ends the call when access is refused after the outage, however well media works", async () => {
    const test = fixture({ grantLifetimeMs: 120000, refresh: "unavailable" });
    await test.run((lifecycle) =>
      Effect.gen(function* () {
        yield* wait(test.advance(OUTAGE_MS));
        expect(lifecycle.getSnapshot().state).toBe("live");
        test.answerRefresh("invalid");
        yield* wait(test.advance(20000));
        expect(lifecycle.getSnapshot()).toMatchObject({ state: "failed", failure: { code: "invalid_access" } });
      }),
    );
  });
});
