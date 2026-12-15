import type { SyncClock } from "./types";

// Sync upgrades before authentication; hello and recovery run after open.
const SYNC_DIAL_TIMEOUT_MS = 10_000;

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
  #cancel: (() => void) | undefined;
  start(clock: Pick<SyncClock, "setTimeout" | "clearTimeout">, onTimeout: () => void, timeoutMs = SYNC_DIAL_TIMEOUT_MS + 5_000 * Math.min(2, this.#timedOut)): void {
    this.cancel();
    this.#cancel = scheduleSyncDialDeadline(
      clock,
      () => {
        this.#cancel = undefined;
        this.#timedOut += 1;
        onTimeout();
      },
      timeoutMs,
    );
  }
  cancel(): void {
    if (!this.#cancel) return;
    this.#cancel();
    this.#cancel = undefined;
    this.#timedOut = 0;
  }
}

/**
 * Starts the Sync token fetch while the socket dials instead of after it opens: on a slow link a refresh after open could outlast Sync's
 * hello deadline. A dial that fails never reads the result, so its rejection is held here; the next dial asks again.
 */
export function prefetchDialToken(token: () => string | Promise<string>): Promise<string> {
  const pending = Promise.resolve().then(token);
  pending.catch(() => undefined);
  return pending;
}
