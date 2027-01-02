import { Effect } from "effect";
import { vi } from "vitest";
import { ManualClock } from "./manual-clock";
import { parseParsedAccessGrant } from "../../src/access/grant";
import { createCoreTestPlatform, opaqueAccessGrant } from "../../src/space-client/core.test.helpers";
import type { ConnectionAccessRequest } from "../../src/connection/dependencies";
import { ConnectionLifecycleService, makeConnectionLifecycleLayer, type ConnectionLifecycleCapability } from "../../src/connection/lifecycle";

/** "replaced" renews the access with a new media connection, as the API does once the old one's access ran out. */
type RefreshAnswer = "ok" | "replaced" | "unavailable" | "invalid";
type Phase = "idle" | "connecting" | "recovering" | "live" | "terminal" | "stopped";

/** Lets the work a clock step started run, in real milliseconds. */
const settle = (milliseconds: number) => new Promise<void>((done) => setTimeout(done, milliseconds));

/** The real lifecycle on a manual clock, over Sync, media and access that the test takes down and brings back. */
export function fixture(options: { readonly grantLifetimeMs?: number; readonly refresh?: RefreshAnswer; readonly episodeStatus?: "active" | "ending" | "ended" } = {}) {
  const platform = createCoreTestPlatform();
  const episodeStatus = options.episodeStatus ?? "active";
  const manual = new ManualClock();
  const startedAt = Date.now();
  // Whole milliseconds, as a real clock answers: a jittered delay leaves the manual clock on a fraction.
  const clock = { now: () => Math.floor(startedAt + manual.now()), setTimeout: (callback: () => void, delay: number) => manual.setTimeout(callback, delay), clearTimeout: (handle: unknown) => manual.clearTimeout(handle) };
  let refresh: RefreshAnswer = options.refresh ?? "ok";
  const calls = { restart: 0, createSync: 0, access: 0 };
  let whenRestarted = () => {};
  const restart = async () => {
    calls.restart += 1;
    whenRestarted();
  };
  let syncGone = false;
  const createSync = (...input: Parameters<typeof platform.dependencies.createSyncClient>) => {
    calls.createSync += 1;
    return syncGone ? { ...platform.sync, start: async () => Promise.reject(new Error("Sync is unreachable")) } : platform.dependencies.createSyncClient(...input);
  };
  const media = platform.dependencies.createMediaClient({ access: parseParsedAccessGrant(opaqueAccessGrant(1)), credential: async () => "unused", onFailure: () => {}, onScreenEnded: () => {} });
  let generation = 1;
  const access = async (request: ConnectionAccessRequest) => {
    calls.access += 1;
    if (request.reason !== "join" && refresh === "invalid") throw Object.assign(new Error("Participant access was revoked"), { code: "access.invalid" });
    if (request.reason !== "join" && refresh === "unavailable") throw new Error("The access service is unreachable");
    if (request.replaceMediaConnection || (request.reason !== "join" && refresh === "replaced")) generation += 1;
    const grant = opaqueAccessGrant(1, String(generation), `connection-${generation}`);
    const expires_at = new Date(clock.now() + (options.grantLifetimeMs ?? 3600000)).toISOString();
    return parseParsedAccessGrant({ ...grant, sync: { ...grant.sync, expires_at }, media: { ...grant.media, expires_at } });
  };
  const mediaPhase = (phase: "live" | "recovering" | "failed") => {
    const snapshot = platform.media.getSnapshot();
    platform.media.emit({ ...snapshot, failure: phase === "failed" ? { code: "peer_connection_failed", recoverable: true } : null, connection: { ...snapshot.connection, phase } });
  };
  const syncPhase = (phase: Phase, terminalReason?: string) => {
    const snapshot = platform.sync.getSnapshot();
    platform.emitSync({ ...snapshot, connection: { ...snapshot.connection, phase, ...(terminalReason ? { terminalReason } : {}) } as typeof snapshot.connection });
  };
  const advance = async (milliseconds: number) => {
    const target = manual.now() + milliseconds;
    await settle(10);
    // Jump to the next due timer, but never more than a second at a time, and let the work each jump starts settle
    // before the next. A loaded runner can still be scheduling the timer a jump starts when the next jump is chosen,
    // so jumping straight to the target would skip it; 100 ms slices instead paid a real setTimeout per slice, which
    // the Windows runner rounds up to its ~15 ms timer tick.
    while (manual.now() < target) {
      manual.advance(Math.min(Math.max(manual.nextDueAt() ?? target, manual.now()), target, manual.now() + 1000) - manual.now());
      await settle(0);
    }
    await settle(10);
  };
  const leaveAck = Promise.withResolvers<Awaited<ReturnType<typeof platform.sync.leave>>>();
  const ackLeave = () => leaveAck.resolve({ type: "ack", command_id: "leave", delivery: "original", outcome: "satisfied", revision: 2, state_digest: "digest" });
  const run = (exercise: (lifecycle: ConnectionLifecycleCapability) => Effect.Effect<void>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const lifecycle = yield* Effect.service(ConnectionLifecycleService);
        yield* lifecycle.join();
        yield* exercise(lifecycle).pipe(Effect.ensuring(Effect.sync(ackLeave)));
      }).pipe(
        Effect.scoped,
        Effect.provide(
          makeConnectionLifecycleLayer({
            access,
            apiBaseURL: "https://api.chalk.test",
            syncURL: "wss://sync.chalk.test/v1/sync",
            dependencies: { ...platform.dependencies, clock, createSyncClient: createSync, createMediaClient: () => ({ ...media, restart }), getEpisodeStatus: async () => episodeStatus },
          }),
        ),
      ),
    );
  return {
    platform,
    calls,
    /** Makes the next restarts bring the media back to live, as a working media client does. */
    restartRecoversMedia: () => {
      whenRestarted = () => mediaPhase("live");
    },
    mediaPhase,
    syncPhase,
    advance,
    run,
    ackLeave,
    holdLeave: () => vi.spyOn(platform.sync, "leave").mockReturnValue(leaveAck.promise),
    /** Every Sync client made from now on fails to start, so a Sync that goes down never comes back. */
    loseSyncForGood: () => {
      syncGone = true;
    },
    bringSyncBack: () => {
      syncGone = false;
    },
    /** Sync goes away for a client that redials by itself, as the real one does. Once the returned call is made, its next dial gets through. */
    loseSyncUntilDialed: () => {
      let answers = false;
      Object.assign(platform.sync, { restartTransport: () => {}, dialNow: () => answers && syncPhase("live") });
      syncPhase("connecting");
      return () => {
        answers = true;
      };
    },
    /** What the access service answers every refresh from now on. */
    answerRefresh: (answer: RefreshAnswer) => {
      refresh = answer;
    },
  };
}

/** Runs an async step of the fixture inside a test's Effect. */
export const wait = (promise: Promise<void>) => Effect.promise(() => promise);
