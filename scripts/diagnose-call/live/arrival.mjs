// @ts-check
/**
 * Two ways a person never got into a call, from the seats Postgres holds and the telemetry each seat's browser sent:
 * - `never_arrived` (degraded): the Tenant's server made the person a seat, and no browser ever sent telemetry for any of their
 *   seats, so the link was never opened or the page died before the SDK loaded. It is judged only when the window's telemetry covers
 *   the person's whole time in the Episode, from their first seat until the Episode ended (with ARRIVAL_GRACE_MS for late uploads)
 *   or now: a browser may have sent telemetry before the window or after it, and silence the sweep did not read proves nothing.
 * - `mic_denied_loop` (broken): two or more consecutive seats of the person each reported the microphone permission denied, gave up
 *   quickly (never joined, or left within LOOP_SEAT_MS), and were replaced by the next seat within LOOP_SEAT_MS of their end. A working
 *   seat between two denials, or a long gap before the person came back, splits them into separate denials, not one loop. Rejoining cannot fix a blocked permission, so each new seat fails the same
 *   way until the person allows the microphone. A seat that stays in the call with the microphone denied (a listener, a host's
 *   observer account) is not a loop.
 */
import { participantHash } from "../rows.mjs";

/** @typedef {import("../seats.mjs").Seat} SweepSeat */
/** @typedef {import("../seat-telemetry.mjs").SeatTelemetry} SweepSeatTelemetry */
/** @typedef {{ level: string, code: string, who: string, at_ms: number, detail: string }} SweepFinding a finding as the person rules make it (signals.mjs turns it into the engine's) */
/** @typedef {(level: SweepFinding["level"], code: string, who: string, at_ms: number, detail: string) => SweepFinding} MakeFinding */

/** A seat this young may still be loading, so its silence says nothing yet. */
const ARRIVAL_GRACE_MS = 120_000;
/** A seat that ended this soon after it was made gave up rather than stayed, and a seat made this soon after the last one ended replaced it. */
const LOOP_SEAT_MS = 300_000;

/**
 * @param {readonly SweepSeat[]} seats one person's seats in one Episode, in seat order
 * @param {readonly SweepSeatTelemetry[]} telemetry the Episode's telemetry, one row per seat that sent any
 * @param {MakeFinding} finding
 * @param {(made: number) => boolean} covers whether the sweep read every telemetry row from `made` to the end of the Episode
 * @returns {SweepFinding[]}
 */
export function arrivalFindings(seats, telemetry, finding, covers) {
  const who = `"${seats[0].name ?? "unnamed"}"`;
  const rows = seats.flatMap((seat) => telemetry.filter((row) => row.participant === participantHash(seat.participant)));
  const arrival = arrivalFinding(seats, rows, finding, who, covers);
  return arrival.length > 0 ? arrival : loopFinding(seats, rows, finding, who);
}

/** @param {readonly SweepSeat[]} seats @param {readonly SweepSeatTelemetry[]} rows @param {MakeFinding} finding @param {string} who @param {(made: number) => boolean} covers */
function arrivalFinding(seats, rows, finding, who, covers) {
  const made = Date.parse(seats[0].created_at);
  if (!neverArrived(seats, rows) || !covers(made)) return [];
  return [finding("degraded", "never_arrived", who, made, `the Tenant's server made ${count(seats.length)}, and no browser ever sent telemetry for any: the link was never opened, or the page failed before the SDK loaded`)];
}

/** @param {readonly SweepSeat[]} seats @param {readonly SweepSeatTelemetry[]} rows @param {MakeFinding} finding @param {string} who */
function loopFinding(seats, rows, finding, who) {
  const denied = new Set(rows.filter((row) => Number(row.mic_denied) > 0).map((row) => row.participant));
  const looped = longestRun(seats, (seat, next) => denied.has(participantHash(seat.participant)) && gaveUp(seat) && replaced(seat, next));
  if (looped.length < 2) return [];
  return [finding("broken", "mic_denied_loop", who, Date.parse(looped[0].created_at), `${looped.length} seats in a row reported the microphone permission denied and were replaced within ${LOOP_SEAT_MS / 60_000} min; rejoining cannot fix it until they allow the microphone in the browser`)];
}

/** @param {readonly SweepSeat[]} seats @param {readonly SweepSeatTelemetry[]} rows */
const neverArrived = (seats, rows) => rows.length === 0 && seats.every((seat) => seat.joined_at === null);

/**
 * A covers check for arrivalFindings: the window starts at or before the first seat and reaches the Episode's end plus
 * ARRIVAL_GRACE_MS, or now for an Episode still open (whose first seat must be ARRIVAL_GRACE_MS old, since it may still be loading).
 * @param {{ ended_at: string | null }} episode @param {{ from_ms: number, to_ms: number }} window @param {number} now
 */
export const covered = (episode, window, now) => (/** @type {number} */ made) => {
  const end = episode.ended_at === null ? now : Math.min(now, Date.parse(episode.ended_at) + ARRIVAL_GRACE_MS);
  return window.from_ms <= made && window.to_ms >= end && now - made >= ARRIVAL_GRACE_MS;
};

/**
 * The longest stretch of consecutive seats each linked to the seat after it.
 * @param {readonly SweepSeat[]} seats @param {(seat: SweepSeat, next: SweepSeat) => boolean} linked
 */
function longestRun(seats, linked) {
  /** @type {SweepSeat[]} */ let best = [];
  /** @type {SweepSeat[]} */ let run = [];
  seats.slice(0, -1).forEach((seat, index) => {
    run = linked(seat, seats[index + 1]) ? [...run, seat] : [];
    if (run.length > best.length) best = run;
  });
  return best;
}

/**
 * The next seat came after this one ended (its leave, or its creation if it never left) and within LOOP_SEAT_MS of it. A seat made
 * while this one was still open is the person on another device or tab, not a replacement.
 * @param {SweepSeat} seat @param {SweepSeat} next
 */
const replaced = (seat, next) => {
  const delay = Date.parse(next.created_at) - Date.parse(seat.left_at ?? seat.created_at);
  return delay >= 0 && delay <= LOOP_SEAT_MS;
};

/** A seat that never joined, or left soon after it was made. @param {SweepSeat} seat */
const gaveUp = (seat) => seat.joined_at === null || (seat.left_at !== null && Date.parse(seat.left_at) - Date.parse(seat.created_at) <= LOOP_SEAT_MS);

/** @param {number} n */
const count = (n) => (n === 1 ? "a seat" : `${n} seats`);
