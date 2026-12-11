import type { SyncClock } from "./types";

// Sync upgrades before authentication; hello and recovery run after open.
const SYNC_DIAL_TIMEOUT_MS = 10_000;

export function scheduleSyncDialDeadline(clock: Pick<SyncClock, "setTimeout" | "clearTimeout">, onTimeout: () => void, timeoutMs = SYNC_DIAL_TIMEOUT_MS): () => void {
  const allowance = Number.isFinite(timeoutMs) ? Math.min(60_000, Math.max(SYNC_DIAL_TIMEOUT_MS, timeoutMs)) : SYNC_DIAL_TIMEOUT_MS;
  const timer = clock.setTimeout(onTimeout, allowance);
  return () => clock.clearTimeout(timer);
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
