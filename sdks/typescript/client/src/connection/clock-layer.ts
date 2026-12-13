import { Clock, Duration, Effect, Layer } from "effect";
import type { ConnectionDependencies } from "./dependencies";

/** Effect's Clock read from the injected clock, so one test clock drives wall time, elapsed time and sleeps. */
export function makeInjectedClockLayer(clock: ConnectionDependencies["clock"]) {
  const nanos = () => BigInt(clock.now()) * 1000000n;
  return Layer.succeed(Clock.Clock, {
    currentTimeMillisUnsafe: clock.now,
    currentTimeMillis: Effect.sync(clock.now),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(nanos),
    sleep: (duration: Duration.Duration) =>
      Effect.callback((resume) => {
        const handle = clock.setTimeout(() => resume(Effect.void), Duration.toMillis(duration));
        return Effect.sync(() => clock.clearTimeout(handle));
      }),
  });
}
