import { seconds, short } from "./call.mjs";
import { cause, finding } from "./finding.mjs";
import { attr } from "./rows.mjs";

/** How soon after a Leave a seat that never joined counts as that Leave's ghost. */
const GHOST_WINDOW_MS = 10_000;

const leftAt = (seat) => Date.parse(attr(seat, "left_at") ?? "");

/** The latest Leave of another seat in the window before `seat` opened. */
function leaveBefore(seats, seat) {
  return seats.filter((other) => other !== seat && leftAt(other) <= seat.time && seat.time - leftAt(other) <= GHOST_WINDOW_MS).sort((a, b) => leftAt(b) - leftAt(a))[0];
}

/**
 * A seat that never joined, opened seconds after another seat's Leave in the same Episode. The leaving client asked its app for access
 * after Leave, and the app answered by seating the person again, so the seat's media session closes never_connected and its presence
 * expires: both are this finding, not a network fault.
 */
function ghostSeats(call) {
  const seats = call.rows.filter((row) => row.event === "db.participant");
  return seats.flatMap((seat) => {
    if (attr(seat, "joined_at")) return [];
    const leave = leaveBefore(seats, seat);
    if (!leave) return [];
    return [
      finding(
        "ghost_seat",
        seat.participant,
        seat.time,
        leftAt(seat) || seat.time,
        `a seat opened ${seconds(seat.time - leftAt(leave))} s after a Leave in this Episode (the latest was ${short(leave.participant)}'s) and never joined`,
        cause("the leaving client asked its app for access after Leave and the app seated the person again (Chalk SDKs before access stayed closed after Leave did this on every final Leave)", "leaving", "client"),
        [leave, seat],
      ),
    ];
  });
}

/** Adds the ghost seats to `found` and drops what they explain: a ghost's session that never connected and its presence that expired. */
export function withGhostSeats(call, found) {
  const ghosts = ghostSeats(call);
  const ghostly = new Set(ghosts.map((ghost) => ghost.participant));
  return [...ghosts, ...found.filter((candidate) => !(ghostly.has(candidate.participant) && (candidate.kind === "never_connected" || candidate.kind === "connection_expired")))];
}
