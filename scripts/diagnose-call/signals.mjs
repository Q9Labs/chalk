// @ts-check
/**
 * What each seat's own client telemetry says about its connection and its join, as findings:
 * - `reconnect` (degraded): the client tried to reconnect its media.
 * - `sync_socket_closed` (degraded): a Sync socket closed with a code other than 1000 or 1001. A 1012 the client reopened from is Sync's
 *   planned restart (its age limit, or a deploy), not a fault.
 * - `tcp_fallback` (degraded): media ran over TCP, direct or to a TURN relay over TCP or TLS, so loss turns into delay.
 * - `high_rtt` (degraded): the seat's median round trip is above the call verdict's healthy one.
 * - `telemetry_refused` (note): uploads the API refused for the seat (`participant_gone` is a seat that had already left).
 * - `never_arrived` (degraded) and `mic_denied_loop` (broken), per person (live/arrival.mjs).
 * - `seat` (note): one line per seat of a person who had more than one seat or whose seat failed to join (live/seat-story.mjs).
 *
 * Client telemetry is reported, not ledger-checked: a seat that sent nothing has no finding here, which says no report arrived.
 */
import { arrivalFindings } from "./live/arrival.mjs";
import { seatStories } from "./live/seat-story.mjs";
import { cause, finding } from "./finding.mjs";
import { attr } from "./rows.mjs";
import { abnormalClose, seatTelemetry } from "./seat-telemetry.mjs";
import { nameOf, peopleOf } from "./seats.mjs";

/** @typedef {import("./seats.mjs").Seat} Seat */
/** @typedef {import("./seat-telemetry.mjs").SeatTelemetry} SeatTelemetry */

const REPORTED = "(reported, not ledger-checked)";
const STAGES = { never_arrived: "joining", mic_denied_loop: "joining", seat: "joining" };

/** Each value with its count. @param {string[]} values */
const tally = (values) => [...Map.groupBy(values, (value) => value)].map(([value, all]) => `${value}x${all.length}`).join(" ");

/**
 * The Sync socket closes of one seat that were not clean, leaving out a 1012 its client reopened from.
 * @param {readonly any[]} rows the seat's rows
 */
function badCloses(rows) {
  const telemetry = rows.filter((row) => row.event === "sdk.telemetry").sort((a, b) => a.time - b.time);
  return telemetry.filter((row, index) => {
    const code = String(attr(row, "close_code") ?? "");
    if (attr(row, "type") !== "sync_socket_close" || !abnormalClose(code)) return false;
    const reopened = telemetry.slice(index + 1).some((later) => attr(later, "type") === "sync_socket_open" && attr(later, "source_id") === attr(row, "source_id"));
    return !(code === "1012" && reopened);
  });
}

/**
 * The connection signals of one seat.
 * @param {SeatTelemetry} sums @param {readonly any[]} rows the seat's rows @param {number} healthyRtt
 */
function connectionFindings(sums, rows, healthyRtt) {
  const at = Date.parse(sums.first ?? "") || rows[0]?.time || 0;
  const make = (/** @type {string} */ kind, /** @type {string} */ text, /** @type {string} */ stage, /** @type {readonly any[]} */ proof) => finding(kind, sums.participant, at, at, text, cause(`the seat's own client telemetry says so ${REPORTED}`, stage, "client"), proof);
  const closes = badCloses(rows);
  const stats = rows.filter((row) => row.event === "sdk.call_stats");
  const refused = rows.filter((row) => row.event === "sdk.telemetry.rejected");
  return [
    ...(sums.recoveries > 0
      ? [
          make(
            "reconnect",
            `tried to reconnect its media ${sums.recoveries} times`,
            "reconnecting",
            rows.filter((row) => attr(row, "type") === "recovery_attempt"),
          ),
        ]
      : []),
    ...(closes.length > 0 ? [make("sync_socket_closed", `had its Sync socket closed with ${tally(closes.map((row) => String(attr(row, "close_code"))))}`, "connecting", closes)] : []),
    ...(sums.tcp > 0 ? [make("tcp_fallback", `sent ${sums.tcp} of ${sums.stats} stats samples over TCP, so loss turns into delay`, "connecting", stats)] : []),
    ...(sums.rtt_p50 !== null && sums.rtt_p50 > healthyRtt ? [make("high_rtt", `had a median round trip of ${Math.round(sums.rtt_p50)} ms, above the healthy ${healthyRtt} ms`, "connecting", stats)] : []),
    ...(refused.length > 0 ? [{ ...make("telemetry_refused", `had uploads the API refused: ${tally(sums.rejected)}`, "unknown", refused), benign: true }] : []),
  ];
}

/**
 * A finding maker for the person rules (arrival, seat stories), which name a person and a time: the finding goes to the seat the
 * `pt_` prefix names, else the person's first seat.
 * @param {Seat[]} seats @param {readonly any[]} rows the Episode's rows @param {number} start the Episode's start, for a rule with no time
 */
function personMaker(seats, rows, start) {
  const hashes = new Set(seats.map((seat) => seat.hash));
  const proof = rows.filter((row) => hashes.has(row.participant));
  return (/** @type {string} */ _level, /** @type {string} */ kind, /** @type {string} */ who, /** @type {number} */ at, /** @type {string} */ detail) => {
    const prefix = /pt_([0-9a-f]{8})/u.exec(who)?.[1];
    const seat = seats.find((one) => prefix !== undefined && one.participant.startsWith(prefix)) ?? seats[0];
    const when = Number.isFinite(at) ? at : start;
    const stage = STAGES[/** @type {keyof typeof STAGES} */ (kind)] ?? "joining";
    return { ...finding(kind, seat.hash, when, when, detail, cause(detail, stage, "client"), proof), benign: kind === "seat", who: kind === "seat" ? `${nameOf(seats)} pt_${seat.participant.slice(0, 8)}` : nameOf(seats) };
  };
}

/**
 * Every client-signal finding of the Episode.
 * @param {{ rows: readonly any[], episode?: any }} call
 * @param {readonly Seat[]} seats
 * @param {{ healthyRtt: number, covers: (made: number) => boolean }} options
 */
export function signalFindings(call, seats, { healthyRtt, covers }) {
  const telemetry = seatTelemetry(call.rows);
  const rowsOf = Map.groupBy(call.rows, (row) => row.participant);
  const start = call.episode?.time ?? call.rows[0]?.time ?? 0;
  return [
    ...telemetry.flatMap((sums) => connectionFindings(sums, rowsOf.get(sums.participant) ?? [], healthyRtt)),
    ...peopleOf(seats).flatMap((person) => {
      const make = personMaker(person, call.rows, start);
      return [...arrivalFindings(person, telemetry, make, covers), ...seatStories(person, telemetry, make)];
    }),
  ];
}
