import { Clock, Duration, Effect, Layer } from "effect";
import type { ConnectionDependencies } from "./dependencies";

/** Effect's Clock read from the injected clock, so one test clock drives wall time, elapsed time and sleeps. */
export function makeInjectedClockLayer(clock: ConnectionDependencies["clock"]) {
  const nanos = () => BigInt(clock.now()) * 1000000n;
  // A clock without a monotonic reading counts elapsed time on its wall clock.
  const monotonic = clock.monotonic;
  const monotonicNanos = monotonic ? () => BigInt(Math.round(monotonic() * 1000)) * 1000n : nanos;
  return Layer.succeed(Clock.Clock, {
    currentTimeMillisUnsafe: clock.now,
    currentTimeMillis: Effect.sync(clock.now),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: monotonicNanos,
    monotonicTimeNanos: Effect.sync(monotonicNanos),
    sleep: (duration: Duration.Duration) =>
      Effect.callback((resume) => {
        const handle = clock.setTimeout(() => resume(Effect.void), Duration.toMillis(duration));
        return Effect.sync(() => clock.clearTimeout(handle));
      }),
  });
}
