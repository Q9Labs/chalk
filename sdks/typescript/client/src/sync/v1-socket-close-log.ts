import type { SyncRecoveryDiagnostic } from "./connect-diagnostics";

/** Sync closes with this when it restarts or drains for a deploy. */
export const SERVER_RESTART_CLOSE_CODE = 1012;
const MAX_SOCKET_CLOSES = 50;
/** One refused socket can be a server restarting. Two in a row look like a seat that is gone. */
const REFUSED_SOCKETS = 2;
const FRESH_ACCESS_INTERVAL_MS = 3000;

/**
 * The socket closes of one client run, kept for the recovery diagnostic (the latest 50 and how many older ones were dropped), and
 * whether the outage began when Sync itself closed the live socket to restart or drain, rather than with a network failure.
 *
 * It also says when the seat itself looks refused. Sync closes a dead seat with 1008, but iOS often reports 1001 for it, so the code
 * alone cannot tell: a socket that opened and closed before Sync said welcome was turned away.
 */
export class V1SocketCloseLog {
  closes: SyncRecoveryDiagnostic["socketCloses"][number][] = [];
  omitted = 0;
  #serverDrain = false;
  #refused = 0;
  #askedAt = Number.NEGATIVE_INFINITY;

  reset(): void {
    this.#refused = 0;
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

  /** Sync, not this client, closed a socket that had opened and was never welcomed. */
  turnedAway(event: { readonly code: number }): void {
    if (event.code !== SERVER_RESTART_CLOSE_CODE) this.#refused += 1;
  }

  /** Sync accepted this seat. */
  welcomed(): void {
    this.#refused = 0;
  }

  /** Whether the next dial should ask for fresh access instead of using the token it holds. True at most once every few seconds. */
  takeFreshAccess(now: number): boolean {
    if (this.#refused < REFUSED_SOCKETS || now - this.#askedAt < FRESH_ACCESS_INTERVAL_MS) return false;
    this.#askedAt = now;
    return true;
  }

  /** Sync is live again, so the drain is over. */
  recovered(): void {
    this.#serverDrain = false;
  }

  get serverDrain(): boolean {
    return this.#serverDrain;
  }
}
