import type { ConnectionOptions } from "./index";

// SFU negotiation can take 35s; the lifecycle waiting budget must not cancel its ownership.
export const MEDIA_RECOVERY_TIMEOUT_MS = 60000;
// The seat lease outlives its last renewal by 120 s plus a 1 s sweep (presence.ex), so Sync recovery outlasts the held seat.
// Past it the call goes on only while its media does (mediaCarriesCall).
export const SEAT_HOLD_MS = 125000;
// Short enough that a call is back well inside its 120 s seat once Sync or the API answers again.
export const BACKGROUND_RETRY_MAX_MS = 15000;
const MAX_RECOVERY_ATTEMPTS = 3;
const REFRESH_RETRY_MS = 5000;

export type RecoveryKind = "sync" | "media";

export type RecoveryPlan = {
  readonly kind: RecoveryKind;
  readonly deadline: number;
  readonly attempts: number | null;
  readonly delays: readonly number[];
};

/** A call held by its media plans in short rounds, so media that drops meanwhile is recovered in the next one. */
export function recoveryPlan(kind: RecoveryKind, now: number, options: ConnectionOptions["recovery"], heldByMedia: boolean): RecoveryPlan {
  const budget = boundedInteger(options?.budgetMs, kind === "sync" ? SEAT_HOLD_MS : MEDIA_RECOVERY_TIMEOUT_MS, 1, SEAT_HOLD_MS);
  return {
    kind,
    deadline: now + (heldByMedia ? Math.min(budget, BACKGROUND_RETRY_MAX_MS) : budget),
    attempts: kind === "sync" ? boundedInteger(options?.maxAttempts, MAX_RECOVERY_ATTEMPTS, 1, 10) : null,
    delays: options?.backoffMs?.length ? options.backoffMs : kind === "media" ? [1000, 2000, 4000, 6000] : [250, 500, 1000, 2000],
  };
}

export function recoveryDelay(plan: RecoveryPlan, attempt: number): number {
  const delay = plan.delays[Math.min(attempt - 1, plan.delays.length - 1)] ?? 0;
  const finiteDelay = Number.isFinite(delay) ? Math.max(0, delay) : 0;
  const mediaMinimum = [1000, 2000, 4000][attempt - 1] ?? 6000;
  // Sync drops every client at once, so its retries spread ±30% instead of redialing in lockstep.
  return plan.kind === "media" ? Math.min(6000, Math.max(mediaMinimum, finiteDelay)) : finiteDelay * (0.7 + 0.6 * Math.random());
}

export const accessExpired = (expiresInMs: number | null): boolean => expiresInMs !== null && expiresInMs <= 0;

/** The wait after the nth refresh of the access grant failed in a row. Access that still works is tried once more as it runs out. */
export function refreshRetryDelay(failures: number, expiresInMs: number | null): number {
  const retryIn = Math.min(BACKGROUND_RETRY_MAX_MS, REFRESH_RETRY_MS * 2 ** (failures - 1));
  return expiresInMs === null || accessExpired(expiresInMs) ? retryIn : Math.min(retryIn, expiresInMs);
}

export function boundedInteger(value: number | undefined, fallback: number, minimum: number, maximum: number): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < minimum || result > maximum) throw new TypeError(`Expected an integer between ${minimum} and ${maximum}`);
  return result;
}
