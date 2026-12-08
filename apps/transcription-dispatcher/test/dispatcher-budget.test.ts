import { describe, expect, it } from "vitest";
import { CLEANUP_BATCH, runDispatcher } from "../src/dispatcher.js";
import type { DispatcherDependencies } from "../src/types.js";

function recordingClaims() {
  const limits: Record<string, number> = {};
  const claim = (queue: string) => async (input: { limit: number }) => {
    limits[queue] = input.limit;
    return { assignments: [] };
  };
  const control = { claim: claim("transcription"), claimFinalize: claim("finalize"), claimCleanup: claim("cleanup") };
  const dependencies = { config: { maxBatch: 3, concurrency: 3, timeoutReserveMs: 1_000, provider: { circuitFailureThreshold: 3, circuitCooldownMs: 60_000 } }, control } as unknown as DispatcherDependencies;
  return { limits, dependencies };
}

describe("the minute reconcile's claim budget", () => {
  it("gives cleanup its own batch instead of a share of the provider budget", async () => {
    const { limits, dependencies } = recordingClaims();
    await runDispatcher({ source: "reconcile" }, { getRemainingTimeInMillis: () => 60_000 }, dependencies);
    expect(limits).toEqual({ transcription: 2, finalize: 1, cleanup: CLEANUP_BATCH });
  });

  it("keeps the whole provider budget for a transcription wake", async () => {
    const { limits, dependencies } = recordingClaims();
    await runDispatcher({ source: "wake" }, { getRemainingTimeInMillis: () => 60_000 }, dependencies);
    expect(limits).toEqual({ transcription: 3 });
  });
});
