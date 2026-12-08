// @ts-check
/**
 * Two ways a person never got into a call, from the seats Postgres holds and the telemetry each seat's browser sent:
 * - `never_arrived` (degraded): the Tenant's server made the person a seat, and no browser ever sent telemetry for any of their
 *   seats, so the link was never opened or the page died before the SDK loaded. A seat younger than ARRIVAL_GRACE_MS is not judged.
 * - `mic_denied_loop` (broken): two or more of the person's seats reported the microphone permission denied and gave up quickly (never
 *   joined, or left within LOOP_SEAT_MS) for another seat. Rejoining cannot fix a blocked permission, so each new seat fails the same
 *   way until the person allows the microphone. A seat that stays in the call with the microphone denied (a listener, a host's
 *   observer account) is not a loop.
 */
import { participantHash } from "../rows.mjs";

/** @typedef {import("./sweep-read.mjs").SweepSeat} SweepSeat */
/** @typedef {import("./sweep-read.mjs").SweepSeatTelemetry} SweepSeatTelemetry */
/** @typedef {import("./sweep.mjs").SweepFinding} SweepFinding */
/** @typedef {(level: SweepFinding["level"], code: string, who: string, at_ms: number, detail: string) => SweepFinding} MakeFinding */

/** A seat this young may still be loading, so its silence says nothing yet. */
const ARRIVAL_GRACE_MS = 120_000;
/** A seat that ended this soon after it was made, for another seat, gave up rather than stayed. */
const LOOP_SEAT_MS = 300_000;

/**
 * @param {readonly SweepSeat[]} seats one person's seats in one Episode, in seat order
 * @param {readonly SweepSeatTelemetry[]} telemetry the Episode's telemetry, one row per seat that sent any
 * @param {MakeFinding} finding
 * @param {number} now
 * @returns {SweepFinding[]}
 */
export function arrivalFindings(seats, telemetry, finding, now) {
  const who = `"${seats[0].name ?? "unnamed"}"`;
  const rows = seats.flatMap((seat) => telemetry.filter((row) => row.participant === participantHash(seat.participant)));
  const made = Date.parse(seats[0].created_at);
  if (neverArrived(seats, rows, made, now)) return [finding("degraded", "never_arrived", who, made, `the Tenant's server made ${count(seats.length)}, and no browser ever sent telemetry for any: the link was never opened, or the page failed before the SDK loaded`)];
  const denied = new Set(rows.filter((row) => (row.mic_denied ?? 0) > 0).map((row) => row.participant));
  const looped = seats.filter((seat, index) => denied.has(participantHash(seat.participant)) && index < seats.length - 1 && gaveUp(seat));
  return looped.length < 2
    ? []
    : [finding("broken", "mic_denied_loop", who, Date.parse(looped[0].created_at), `${looped.length} seats in a row reported the microphone permission denied and were replaced within ${LOOP_SEAT_MS / 60_000} min; rejoining cannot fix it until they allow the microphone in the browser`)];
}

/** @param {readonly SweepSeat[]} seats @param {readonly SweepSeatTelemetry[]} rows @param {number} made @param {number} now */
const neverArrived = (seats, rows, made, now) => rows.length === 0 && seats.every((seat) => seat.joined_at === null) && now - made >= ARRIVAL_GRACE_MS;

/** A seat that never joined, or left soon after it was made. @param {SweepSeat} seat */
const gaveUp = (seat) => seat.joined_at === null || (seat.left_at !== null && Date.parse(seat.left_at) - Date.parse(seat.created_at) <= LOOP_SEAT_MS);

/** @param {number} n */
const count = (n) => (n === 1 ? "a seat" : `${n} seats`);
