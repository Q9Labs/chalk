import { Effect, Fiber, type Scope } from "effect";
import { grantedMediaFromStream, type GrantedMedia } from "../media/failure-diagnostics";
import type { ConnectionMediaDevices } from "./dependencies";
import { releaseLocalTracks } from "./initial-media";
import type { ConnectionLifecycleFailure } from "./lifecycle-failure";

/** How long after asking a join still waits for the devices. Opening one that is already allowed takes less, and the join then carries it as it always did. */
export const DEVICES_OPEN_WITHIN_MS = 2000;

/** What the browser gave a join, with the refusal to show when it gave only part of what was asked. */
export type CapturedMedia = { readonly stream: MediaStream; readonly failure: ConnectionLifecycleFailure | null };

/** A join's microphone and camera. The browser may hold its prompt open for minutes, so the join runs beside the capture instead of behind it. */
export type InitialCapture = {
  /** The answer, or null while the browser is still asking. */
  readonly settled: () => (CapturedMedia & { readonly granted: GrantedMedia }) | null;
  /** Fails only when this page can never capture; a refusal is an answer. */
  readonly result: Effect.Effect<CapturedMedia, ConnectionLifecycleFailure>;
  /** Ends with the answer, or once a device that is already allowed would have opened: whoever is still asked then is looking at a prompt. */
  readonly openedOrPrompting: Effect.Effect<void>;
  /** Stops waiting. A track the browser hands over later is released. */
  readonly abandon: Effect.Effect<void>;
};

export const startInitialCapture = (scope: Scope.Scope, capture: Effect.Effect<CapturedMedia, ConnectionLifecycleFailure>): Effect.Effect<InitialCapture> =>
  Effect.gen(function* () {
    let settled: ReturnType<InitialCapture["settled"]> = null;
    const remembered = Effect.tap(capture, (captured) =>
      Effect.sync(() => {
        settled = { ...captured, granted: grantedMediaFromStream(captured.stream) };
      }),
    );
    const fiber = yield* Effect.forkIn(remembered, scope, { startImmediately: true });
    const patience = yield* Effect.forkIn(Effect.timeoutOption(Fiber.await(fiber), DEVICES_OPEN_WITHIN_MS), scope, { startImmediately: true });
    return { settled: () => settled, result: Fiber.join(fiber), openedOrPrompting: Effect.asVoid(Fiber.await(patience)), abandon: Fiber.interrupt(fiber) };
  });

/** Ends the wait and switches off what the browser already gave. */
export const releaseCapture = (devices: ConnectionMediaDevices, capture: InitialCapture | null): Effect.Effect<void> => {
  if (!capture) return Effect.void;
  const given = Effect.suspend(() =>
    releaseLocalTracks(
      devices,
      (capture.settled()?.stream.getTracks() ?? []).filter((track) => track.readyState !== "ended"),
    ),
  );
  return Effect.andThen(capture.abandon, given);
};

/** Runs the rest of the join, and ends it at once when the page can never capture. */
export const besideCapture = <A, E>(capture: InitialCapture, join: Effect.Effect<A, E>): Effect.Effect<A, E | ConnectionLifecycleFailure> => Effect.raceFirst(join, Effect.andThen(capture.result, Effect.never));

/** The refusal a join carries when it goes live. One that comes after that, because the prompt was still open, goes to `late`. */
export const captureWarning = (scope: Scope.Scope, capture: InitialCapture, late: (failure: ConnectionLifecycleFailure) => void): Effect.Effect<ConnectionLifecycleFailure | null> => {
  const settled = capture.settled();
  if (settled) return Effect.succeed(settled.failure);
  const report = capture.result.pipe(
    Effect.matchEffect({
      onSuccess: ({ failure }) => Effect.sync(() => failure && late(failure)),
      onFailure: (failure) => Effect.sync(() => late(failure)),
    }),
  );
  return Effect.as(Effect.forkIn(report, scope), null);
};
