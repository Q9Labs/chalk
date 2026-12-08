// @ts-check
// fallow-ignore-file complexity -- the CRAP estimate assumes no coverage; live/sweep.test.mjs drives each seat story through the CLI.
/**
 * One line per seat of a person who had more than one seat, or whose seat failed to join: when the seat was made, how its join went
 * and how it ended, from the seat's Postgres row and its own client telemetry. A rejoin is only news with the reason beside it, so
 * the story says why each seat failed (the code the client gave up with, the failed Sync connects and their close codes, Sync dial
 * timeouts, media HTTP errors) and how long the person was away. Telemetry is reported, not ledger-checked, so a seat with no rows
 * says so instead of reading as healthy.
 */
import { participantHash } from "../rows.mjs";
import { timeMs as ms } from "./sweep-read.mjs";

/** @typedef {import("./sweep-read.mjs").SweepSeat} SweepSeat */
/** @typedef {import("./sweep-read.mjs").SweepSeatTelemetry} SweepSeatTelemetry */
/** @typedef {import("./sweep.mjs").SweepFinding} SweepFinding */

/** What a WebSocket close code says, for the codes a Sync socket closes with in production. */
const CLOSE_MEANING = {
  1006: "closed with no close frame, so the network, a proxy or a server restart cut it before Sync answered",
  1011: "Sync hit an internal error",
  1012: "Sync restarted",
  1013: "Sync asked the client to try again later",
  1015: "the TLS handshake failed",
  4000: "the client restarted its own socket",
};

const at = (/** @type {import("./sweep-read.mjs").Time | undefined} */ time) => (Number.isFinite(ms(time)) ? `${new Date(ms(time)).toISOString().slice(11, 19)}Z` : "?");
const seconds = (/** @type {number} */ span) => `${Math.round(span / 1000)} s`;
const count = (/** @type {number} */ n, /** @type {string} */ what) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** Each close code with its count and, once per code, what it means. @param {string[]} codes */
function closes(codes) {
  const counted = [...Map.groupBy(codes, (code) => code)];
  return counted.map(([code, all]) => `close ${code} x${all.length}${code in CLOSE_MEANING ? ` (${CLOSE_MEANING[/** @type {keyof typeof CLOSE_MEANING} */ (code)]})` : ""}`).join(", ");
}

/** How the join went, from the seat's telemetry. @param {SweepSeatTelemetry} row */
function joinTrouble(row) {
  return [
    ...(row.connect_failed ? [`${count(row.connect_failed, "failed Sync connect")}${(row.abnormal_closes ?? []).length > 0 ? `, ${closes(row.abnormal_closes ?? [])}` : ""}`] : []),
    ...(row.dial_timeouts ? [`${count(row.dial_timeouts, "Sync dial timeout")} (the Sync socket did not open in time)`] : []),
    ...((row.media_http ?? []).length > 0 ? [`media HTTP ${(row.media_http ?? []).map((status) => status).join(",")}`] : []),
  ];
}

/**
 * What the client said when it left. It does not say why, so the page going hidden just before is the nearest clue: a closed or
 * switched tab hides the page first.
 * @param {SweepSeatTelemetry} row
 */
function leaving(row) {
  const hidden = ms(row.hidden_at);
  const lead = ms(row.leaving_at) - hidden;
  const clue = Number.isFinite(lead) && lead >= 0 ? `, ${seconds(lead)} after its page went hidden at ${at(row.hidden_at)}` : "";
  return `the client chose to leave at ${at(row.leaving_at)}${clue} and did not say why`;
}

/** How long the person was away before this seat, or that the seat before it was still open. @param {SweepSeat} seat @param {SweepSeat | undefined} previous */
function away(seat, previous) {
  if (!previous?.left_at) return [];
  const gap = ms(seat.created_at) - ms(previous.left_at);
  return [gap >= 0 ? `${seconds(gap)} after the seat before it left` : `while the seat before it was still open (it left ${at(previous.left_at)})`];
}

/** How the join went: failed with a code, live, joined, or never. @param {SweepSeat} seat @param {SweepSeatTelemetry | undefined} row */
function joining(seat, row) {
  const trouble = row ? joinTrouble(row) : [];
  const after = trouble.length > 0 ? ` after ${trouble.join("; ")}` : "";
  if (row?.failed_at) return `failed to join at ${at(row.failed_at)} with ${(row.failed_codes ?? []).join(",") || "no code"}${after || ", and it reported no Sync trouble"}`;
  if (row?.live_at) return `live ${at(row.live_at)}${after}`;
  return seat.joined_at ? `joined ${at(seat.joined_at)}${after}` : `never joined${after}`;
}

/**
 * The story of one seat. `previous` is the person's seat before it, for how long they were away.
 * @param {SweepSeat} seat
 * @param {SweepSeat | undefined} previous
 * @param {SweepSeatTelemetry | undefined} row
 */
function story(seat, previous, row) {
  const ended = seat.left_at ? [`left ${at(seat.left_at)} (${seat.left_reason ?? "no reason"}${row?.leaving_at ? `; ${leaving(row)}` : ""})`] : [];
  const silent = row ? [] : ["no client telemetry from this seat in the window"];
  const detail = [`made ${at(seat.created_at)}`, ...away(seat, previous), joining(seat, row), ...ended, ...silent].join(", ");
  return { failed: Boolean(row?.failed_at), at_ms: ms(seat.created_at), detail };
}

/**
 * A `seat` note per seat of a person who had more than one seat or a seat that failed to join, in seat order.
 * @param {SweepSeat[]} seats one person's seats, in the order they were made
 * @param {readonly SweepSeatTelemetry[]} telemetry the Episode's telemetry
 * @param {(level: SweepFinding["level"], code: string, who: string, at_ms: number, detail: string) => SweepFinding} finding
 * @returns {SweepFinding[]}
 */
export function seatStories(seats, telemetry, finding) {
  const rows = new Map(telemetry.map((row) => [row.participant, row]));
  const stories = seats.map((seat, index) => ({ seat, ...story(seat, seats[index - 1], rows.get(participantHash(seat.participant))) }));
  if (seats.length < 2 && !stories.some((one) => one.failed)) return [];
  const name = `"${seats[0].name ?? "unnamed"}"`;
  return stories.map((one) => finding("note", "seat", `${name} pt_${one.seat.participant.slice(0, 8)}`, one.at_ms, one.detail));
}
