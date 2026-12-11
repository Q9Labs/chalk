import { clock, seconds, short } from "./call.mjs";
import { cause, finding } from "./finding.mjs";
import { attr } from "./rows.mjs";
import { seatsOf } from "./seats.mjs";

/** How soon after a Leave a seat that never joined counts as that Leave's ghost. */
const GHOST_WINDOW_MS = 10_000;
/** How long after a ghost seat ended its own media close and presence expiry may still arrive. */
const SETTLE_MS = 5_000;

const leftAt = (seat) => Date.parse(attr(seat, "left_at") ?? "");

/**
 * Whether `seat` ended in a real Leave: it was in the call (joined_at) and left with reason left, and its presence did not expire then.
 * A denied or expired admission also gets left_at and reason left without ever joining, so it is no Leave.
 */
const leftForReal = (seat, expiries) => Boolean(attr(seat, "joined_at")) && attr(seat, "last_left_reason") === "left" && !expiries.some((expiry) => expiry.participant === seat.participant && Math.abs(expiry.time - leftAt(seat)) <= SETTLE_MS);

/** A host who denied a waiting-room request, or a request that timed out, also ends a seat that never joined: that is no ghost. */
const refused = (seat) => ["denied", "expired"].includes(attr(seat, "admission"));

/**
 * Who a seat row says its person is: the identity or account, else the Tenant's metadata, else the name, or null for a seat that
 * carries none of them.
 */
function whoOf(row) {
  const [seat] = seatsOf([row]);
  if (!seat) return null;
  const metadata = seat.metadata && Object.keys(seat.metadata).length > 0 ? `${seat.name}|${JSON.stringify(seat.metadata)}` : null;
  return seat.identity ?? seat.account ?? metadata ?? (seat.name ? `name:${seat.name}` : null);
}

/** The app seats the leaving person again, so a seat that says who it is must say the same person as the Leave. */
const samePerson = (a, b) => {
  const [left, opened] = [whoOf(a), whoOf(b)];
  return left === null || opened === null || left === opened;
};

/** The latest real Leave of the same person in the window before `seat` opened. */
function leaveBefore(leaves, seat) {
  return leaves.filter((other) => other !== seat && leftAt(other) <= seat.time && seat.time - leftAt(other) <= GHOST_WINDOW_MS && samePerson(other, seat)).sort((a, b) => leftAt(b) - leftAt(a))[0];
}

/**
 * A seat that ended without ever joining, opened seconds after another seat's Leave in the same Episode. The leaving client asked its app for access
 * after Leave, and the app answered by seating the person again, so the seat's media session closes never_connected and its presence
 * expires: both are this finding, not a network fault. A seat still joining has no left_at yet, so it is never a ghost. Timing is the
 * link to the Leave besides the person (a seat that says who it is must be the person who left), so the finding says likely and shows
 * the Leave and the gap.
 */
function ghostSeats(call) {
  const seats = call.rows.filter((row) => row.event === "db.participant");
  const expiries = call.rows.filter((row) => row.event === "db.journey_event" && attr(row, "journey_name") === "participant.connection_expired");
  const leaves = seats.filter((seat) => leftForReal(seat, expiries));
  return seats.flatMap((seat) => {
    const leave = mayBeGhost(seat) ? leaveBefore(leaves, seat) : undefined;
    return leave ? [ghostOf(seat, leave)] : [];
  });
}

/** A seat that ended without joining and was no refused admission. */
const mayBeGhost = (seat) => !attr(seat, "joined_at") && Boolean(leftAt(seat)) && !refused(seat);

function ghostOf(seat, leave) {
  const ghost = finding(
    "ghost_seat",
    seat.participant,
    seat.time,
    leftAt(seat),
    `likely a ghost seat after a Leave: it opened ${seconds(seat.time - leftAt(leave))} s after ${short(leave.participant)}'s Leave at ${clock(leftAt(leave))} (the latest in this Episode) and never joined`,
    cause("the leaving client asked its app for access after Leave and the app seated the person again (Chalk SDKs before access stayed closed after Leave did this on every final Leave)", "leaving", "client"),
    [leave, seat],
  );
  return { ghost, retried: Number(attr(seat, "generation") ?? 1) > 1 };
}

const explainable = (kind) => kind === "never_connected" || kind === "connection_expired";
const during = (ghost, time) => time >= ghost.from && time <= ghost.to + SETTLE_MS;

/** Whether `candidate` is the ghost's own session that never connected or its own presence that expired, inside the ghost's lifetime. */
const explainedBy = ({ ghost, retried }, candidate) => !retried && candidate.participant === ghost.participant && explainable(candidate.kind) && during(ghost, candidate.from);

/**
 * Adds the ghost seats to `found` and drops what they explain. An admission retry reopens a seat under the same participant ID with a
 * higher generation, and the row cannot tell its failures from the ghost's, so a retried seat keeps every failure.
 */
export function withGhostSeats(call, found) {
  const ghosts = ghostSeats(call);
  return [...ghosts.map(({ ghost }) => ghost), ...found.filter((candidate) => !ghosts.some((ghost) => explainedBy(ghost, candidate)))];
}
