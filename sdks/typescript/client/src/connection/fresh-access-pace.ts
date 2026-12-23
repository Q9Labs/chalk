import { Effect } from "effect";
import type { ConnectionAccessEffectService } from "../access/manager";

/** The first wait is short, because the first new access can be lost on the way. After that Sync itself is the likelier fault. */
const FIRST_WAIT_MS = 3000;
/** Sync can come back while the seat is dead, and this request is then all that mends it. So nobody waits longer than this and its spread. */
const LONGEST_WAIT_MS = 27_000;

/**
 * Spaces the fresh access a call asks for while Sync keeps turning its sockets away. A dead seat is mended by the first one. A Sync
 * that turns everyone away is not, and asking on every dial would send each host server the whole call every few seconds. So the
 * waits are 3, 9 and then 27 seconds, each spread by up to half so a class that dropped together does not ask together. The pace
 * belongs to the call and not to a Sync client, which the call replaces during a long outage.
 */
export class FreshAccessPace {
  #wait = FIRST_WAIT_MS;
  #nextAt = 0;

  /** The token for a dial after Sync turned the seat away: a new one when the wait is over, or else the one held. */
  syncToken(access: ConnectionAccessEffectService, now: number) {
    if (now < this.#nextAt) return access.getSyncToken();
    this.#nextAt = now + this.#wait * (1 + Math.random() / 2);
    this.#wait = Math.min(this.#wait * 3, LONGEST_WAIT_MS);
    return Effect.map(access.refresh("access_retry", false), ({ sync }) => sync.token);
  }

  /** Sync is live again, so the next dead seat is mended at once. */
  recovered(): void {
    this.#wait = FIRST_WAIT_MS;
    this.#nextAt = 0;
  }
}
