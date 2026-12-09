import { Effect } from "effect";
import { AccessGrantError } from "../access/grant";
import { AccessSubjectChanged, type ConnectionAccessFailure } from "../access/manager";

/**
 * A live call can lose its seat while the page is frozen: a browser that pauses a hidden tab stops the Sync pings, and
 * once the presence lease runs out the server lets the Participant go. Coming back, Sync ends the seat as
 * `participant_inactive`, an access refresh returns a new seat the integrator admitted, or the media API refuses the old
 * seat and the app refuses to renew it while the Episode is still live. Either way the person never
 * chose to leave, so the call rejoins through a fresh join, as the "Try again" button would. A seat lost again within
 * this spacing fails as before, so a server that keeps refusing the seat cannot loop.
 */
export const SEAT_REJOIN_SPACING_MS = 60_000;

/** Whether an access refresh failed because the integrator admitted a new seat for this person. */
export const seatReplaced = (cause: unknown): boolean => cause instanceof AccessSubjectChanged;

/** Whether the app's answer to renewing the seat says the seat is gone. A seat another tab took over (`connection_superseded`) is not lost: rejoining would take it back. */
export const seatRefused = (cause: unknown): boolean => seatReplaced(cause) || (cause instanceof AccessGrantError && cause.reason !== "connection_superseded");

/** Asks the app to renew a seat the media API refused, and answers whether the app says the seat is gone. Any other answer, a renewal included, leaves the failure as it was. */
export const appRefusesSeat = (renew: Effect.Effect<unknown, ConnectionAccessFailure>): Effect.Effect<boolean> =>
  renew.pipe(
    Effect.flip,
    Effect.map((refusal) => refusal.code === "access.invalid" && seatRefused(refusal.cause)),
    Effect.orElseSucceed(() => false),
  );

/**
 * Spaces a call's lost-seat rejoins: `take` allows one and starts the spacing, or refuses inside it. `settle` tells the join
 * that follows whether it is that rejoin, once: a rejoin that fails ends where a lost seat ended before, on "disconnected".
 */
export class SeatRejoinBudget {
  #lastAt: number | null = null;
  #pending = false;
  take(now: number): boolean {
    if (this.#lastAt !== null && now - this.#lastAt < SEAT_REJOIN_SPACING_MS) return false;
    this.#lastAt = now;
    this.#pending = true;
    return true;
  }
  settle(): boolean {
    const pending = this.#pending;
    this.#pending = false;
    return pending;
  }
}
