import type { SyncRecoveryDiagnostic } from "./connect-diagnostics";

/** Sync closes with this when it restarts or drains for a deploy. */
export const SERVER_RESTART_CLOSE_CODE = 1012;
const MAX_SOCKET_CLOSES = 50;

/**
 * The socket closes of one client run, kept for the recovery diagnostic (the latest 50 and how many older ones were dropped), and
 * whether the outage began when Sync itself closed the live socket to restart or drain, rather than with a network failure.
 */
export class V1SocketCloseLog {
  closes: SyncRecoveryDiagnostic["socketCloses"][number][] = [];
  omitted = 0;
  #serverDrain = false;

  reset(): void {
    this.closes = [];
    this.omitted = 0;
    this.#serverDrain = false;
  }

  /** `live` says the closed socket was the client's live one; `started` says the client run is still going, so the close is kept. */
  record(event: { readonly code: number; readonly wasClean?: boolean }, started: boolean, live: boolean): void {
    if (live) this.#serverDrain = event.code === SERVER_RESTART_CLOSE_CODE;
    if (!started) return;
    this.closes.push({ code: event.code, wasClean: event.wasClean ?? null });
    if (this.closes.length > MAX_SOCKET_CLOSES) {
      this.closes.shift();
      this.omitted += 1;
    }
  }

  /** Sync is live again, so the drain is over. */
  recovered(): void {
    this.#serverDrain = false;
  }

  get serverDrain(): boolean {
    return this.#serverDrain;
  }
}
