import { Clock, Duration, Effect } from "effect";
import { CAPACITY_WAIT_BUDGET_MS, capacityWaitDelayMs, capacityWaitOf, type CapacityWait } from "../access/capacity-wait";
import type { ConnectionAccessFailure } from "../access/manager";

export type { CapacityWait };

/**
 * Runs a join's first access request and, while the server answers that room for the call is
 * starting, asks again after its jittered wait for up to about three minutes. Each wait is set on
 * the holder and published, so the call shows that it is getting ready, and cleared when the join
 * goes on or fails. A Leave interrupts the wait with the join.
 */
export function waitingForRoom<A>(attempt: Effect.Effect<A, ConnectionAccessFailure>, holder: { capacityWait?: CapacityWait }, publish: () => Effect.Effect<void>): Effect.Effect<A, ConnectionAccessFailure> {
  const show = (wait: CapacityWait | undefined) => Effect.sync(() => (holder.capacityWait = wait)).pipe(Effect.andThen(publish()));
  return Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis;
    const next = (): Effect.Effect<A, ConnectionAccessFailure> =>
      attempt.pipe(
        Effect.catch((failure: ConnectionAccessFailure) =>
          Effect.gen(function* () {
            const wait = capacityWaitOf(failure.cause);
            const waitedMs = (yield* Clock.currentTimeMillis) - started;
            const nextAttemptMs = wait ? capacityWaitDelayMs(wait.retryAfterMs) : 0;
            if (!wait || waitedMs + nextAttemptMs > CAPACITY_WAIT_BUDGET_MS) return yield* Effect.fail(failure);
            yield* show({ waitedMs, nextAttemptMs });
            yield* Effect.sleep(Duration.millis(nextAttemptMs));
            return yield* next();
          }),
        ),
      );
    return yield* next().pipe(Effect.ensuring(Effect.suspend(() => (holder.capacityWait ? show(undefined) : Effect.void))));
  });
}

/** What a join that could not reach its access says: that the call could not get ready when it ran out of time waiting for room. */
export function accessUnavailableMessage(cause: unknown): string {
  return capacityWaitOf(cause) ? "Your call could not get ready in time. Try again in a minute." : "Could not reach the Space. Check your network and try again.";
}
