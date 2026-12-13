import { Effect } from "effect";
import type { ParsedAccessGrant } from "../access/grant";
import type { ConnectionDependencies } from "./dependencies";

/**
 * A live call can lose its seat while the page is frozen: a browser that pauses a hidden tab stops the Sync pings, and
 * once the presence lease runs out the server lets the Participant go. That person never chose to leave, so the call
 * rejoins through a fresh join, as the Rejoin button would.
 *
 * Coming back, a lapsed seat looks exactly like one a host removed (Sync ends both as `participant_inactive`, and the
 * app refuses to renew both), so the client never guesses: it rejoins only when the API says the lease ran out. A seat
 * lost again within this spacing ends as before, so a server that keeps letting the seat go cannot loop.
 */
export const SEAT_REJOIN_SPACING_MS = 60_000;

/** One bounded read of the seat's fate. A read that cannot answer is a no. */
export const seatLapsed = (read: ConnectionDependencies["getSeatLapsed"], grant: ParsedAccessGrant): Effect.Effect<boolean> =>
  read
    ? Effect.tryPromise((signal) => read(grant, signal)).pipe(
        Effect.timeout(3000),
        Effect.orElseSucceed(() => false),
      )
    : Effect.succeed(false);

/** Whether a refused credential is down to a lapsed seat. The seat is only asked about after a refusal. */
export const refusedByLapsedSeat = (refused: boolean, read: ConnectionDependencies["getSeatLapsed"], grant: ParsedAccessGrant): Effect.Effect<boolean> => (refused ? seatLapsed(read, grant) : Effect.succeed(false));

/** Spaces a call's lost-seat rejoins: `take` allows one and starts the spacing, or refuses inside it. */
export class SeatRejoinBudget {
  #lastAt: number | null = null;
  take(now: number): boolean {
    if (this.#lastAt !== null && now - this.#lastAt < SEAT_REJOIN_SPACING_MS) return false;
    this.#lastAt = now;
    return true;
  }
}
