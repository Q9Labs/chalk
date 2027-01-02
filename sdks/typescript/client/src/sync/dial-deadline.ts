import type { SyncClock } from "./types";
import { syncAccessRefused } from "./v1-error";

// Sync upgrades before authentication; hello and recovery run after open.
const SYNC_DIAL_TIMEOUT_MS = 10_000;
const SYNC_DIAL_STEP_MS = 5_000;
/** The default join budget: the 10, 15 and 20 s dials, their sub-second retry gaps, and 10 s for hello and recovery on the third socket. */
export const SYNC_STARTUP_TIMEOUT_MS = 3 * SYNC_DIAL_TIMEOUT_MS + 3 * SYNC_DIAL_STEP_MS + 10_000;

export function scheduleSyncDialDeadline(clock: Pick<SyncClock, "setTimeout" | "clearTimeout">, onTimeout: () => void, timeoutMs = SYNC_DIAL_TIMEOUT_MS): () => void {
  const allowance = Number.isFinite(timeoutMs) ? Math.min(60_000, Math.max(SYNC_DIAL_TIMEOUT_MS, timeoutMs)) : SYNC_DIAL_TIMEOUT_MS;
  const timer = clock.setTimeout(onTimeout, allowance);
  return () => clock.clearTimeout(timer);
}

/**
 * One client's Sync dial deadline. A dial after one that timed out gets 5 s more, so 10 s, then 15 s, then 20 s: a dead socket still
 * fails fast on the first try, while a 3G/4G link whose TLS and upgrade take 11 to 18 s finishes on a retry. A dial that ends any other
 * way starts over at 10 s. An explicit allowance stays flat.
 */
export class SyncDialDeadline {
  #timedOut = 0;
  #cancel?: () => void;
  start(clock: Pick<SyncClock, "setTimeout" | "clearTimeout">, onTimeout: () => void, timeoutMs = SYNC_DIAL_TIMEOUT_MS + SYNC_DIAL_STEP_MS * Math.min(2, this.#timedOut)): void {
    this.#cancel = scheduleSyncDialDeadline(
      clock,
      () => {
        this.#cancel = undefined;
        this.#timedOut++;
        onTimeout();
      },
      timeoutMs,
    );
  }
  cancel(): void {
    if (this.#cancel) this.#timedOut = 0;
    this.#cancel?.();
    this.#cancel = undefined;
  }
}

/**
 * Starts the Sync token fetch while the socket dials instead of after it opens: on a slow link a refresh after open could outlast Sync's
 * hello deadline. A dial that fails never reads the result, so its rejection is held here; the next dial asks again. A socket that
 * opens after the fetch failed asks once more: the way is clear now, and giving that socket up would cost several seconds of backoff.
 */
export function prefetchDialToken(token: () => string | Promise<string>): () => Promise<string> {
  const pending = Promise.resolve().then(token);
  pending.catch(() => undefined);
  return () => pending.catch((error: unknown) => (syncAccessRefused(error) ? Promise.reject(error) : token()));
}
