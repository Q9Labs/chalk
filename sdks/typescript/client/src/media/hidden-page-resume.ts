// A phone or tablet that locks suspends the page, and the SFU closes a session whose ICE consent stops: 5 s to
// disconnected, then 15 s to failed (features/media/sfu/internal/media/peerfactory.go). A page that comes back after
// that has a dead session, so an in-place ICE restart against it can only fail. Go straight to a fresh session.
import { HIDDEN_PAGE_SESSION_EXPIRY_MS, HIDDEN_PAGE_RESUME_WINDOW_MS } from "./sfu-limits";

export class HiddenPageResume {
  readonly #needsFreshSession: () => boolean;
  readonly #replace: () => void;
  #hiddenSince: number | undefined;
  // After a long hide, until this time a connection that is not live is treated as a dead session.
  #staleUntil = 0;

  /** needsFreshSession: the call is running and its connection is not live. replace: open the fresh session. */
  constructor(needsFreshSession: () => boolean, replace: () => void) {
    this.#needsFreshSession = needsFreshSession;
    this.#replace = replace;
  }

  page(hidden: boolean, now: number): void {
    if (hidden) {
      this.#hiddenSince ??= now;
      return;
    }
    const hiddenFor = this.#hiddenSince === undefined ? 0 : now - this.#hiddenSince;
    this.#hiddenSince = undefined;
    if (hiddenFor >= HIDDEN_PAGE_SESSION_EXPIRY_MS) this.#staleUntil = now + HIDDEN_PAGE_RESUME_WINDOW_MS;
    this.check(now);
  }

  /** Call on every connection state change: a path that drops just after the page returns is the expired session. */
  check(now: number): void {
    if (!this.presumedExpired(now) || !this.#needsFreshSession()) return;
    this.#staleUntil = 0;
    this.#replace();
  }

  /** While true, an ICE restart would target a session the SFU already closed. */
  presumedExpired(now: number): boolean {
    return now < this.#staleUntil;
  }
}
