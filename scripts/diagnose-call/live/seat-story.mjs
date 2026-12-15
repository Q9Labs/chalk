// @ts-check
/**
 * One line per seat of a person who had more than one seat, or whose seat failed to join: when the seat was made, how its join went
 * and how it ended, from the seat's Postgres row and its own client telemetry. A rejoin is only news with the reason beside it, so
 * the story says why each seat failed (the code the client gave up with, the failed Sync connects and their close codes, Sync dial
 * timeouts, media HTTP errors) and how long the person was away. Telemetry is reported, not ledger-checked, so a seat with no rows
 * says so instead of reading as healthy.
 *
 * The join trouble is what the client sent while it was still joining (sweep-read.mjs), so a call that dropped after it went live
 * is not told as a failed join. A time from telemetry is when the API received the upload, so the story says `by` it; spans between
 * the client's own events come from its own clock. A seat whose client failed to open Sync says whether Sync logged its socket
 * (Sync writes one once the socket's token names the seat), so a stalled upgrade reads apart from a socket Sync took and closed.
 */
import { participantHash } from "../rows.mjs";
import { timeMs as ms } from "./sweep-read.mjs";

/** @typedef {import("../seats.mjs").Seat} SweepSeat */
/** @typedef {import("../seat-telemetry.mjs").SeatTelemetry} SweepSeatTelemetry */
/** @typedef {{ level: string, code: string, who: string, at_ms: number, detail: string }} SweepFinding a finding as the person rules make it (signals.mjs turns it into the engine's) */
/** @typedef {import("./arrival.mjs").SyncSockets} SyncSockets */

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

/** `<source_id>:<elapsed_ms>[:<status>]` entries as one page load's clock readings. @param {string[] | undefined} entries */
const readings = (entries) =>
  (entries ?? []).map((entry) => {
    const [source, elapsed, status] = entry.split(":");
    return { source, elapsed: elapsed === "" ? NaN : Number(elapsed), status };
  });

/** The media HTTP statuses the client hit before its own page load went live (all of them if it never did). @param {SweepSeatTelemetry} row */
function joinHttp(row) {
  const lives = readings(row.lives);
  return readings(row.media_http).flatMap(({ source, elapsed, status }) => {
    const live = Math.min(...lives.filter((one) => one.source === source).map((one) => one.elapsed));
    return Number.isNaN(elapsed) || elapsed < live ? [status] : [];
  });
}

/** How long before the client left its page went hidden, on the leaving page load's own clock; NaN if no one clock has both,
 * or if the query dropped some hides (the one just before the leave may be among them). @param {SweepSeatTelemetry} row */
function hiddenLead(row) {
  const [leaving, ...more] = readings(row.leavings);
  if (!leaving || more.length > 0 || (row.hidden_count ?? 0) > (row.hiddens ?? []).length) return NaN;
  const hidden = readings(row.hiddens).filter((one) => one.source === leaving.source && one.elapsed <= leaving.elapsed);
  return hidden.length > 0 ? leaving.elapsed - Math.max(...hidden.map((one) => one.elapsed)) : NaN;
}

/** Where the failed Sync dials went and what network the browser said it had, from SDKs that report it. @param {SweepSeatTelemetry} row */
function dialContext(row) {
  return [
    ...((row.sync_hosts ?? []).length > 0 ? [`dialled ${(row.sync_hosts ?? []).join(",")}`] : []),
    ...(row.offline_dials ? [`${row.offline_dials} while the browser said it was offline`] : []),
    ...((row.networks ?? []).length > 0 ? [`on ${(row.networks ?? []).map((net) => net.replace(/\/$/u, "")).join(",")}`] : []),
  ];
}

/**
 * What the failed page load's own media stats prove about its path to the SFU. A reload keeps the participant, so samples from an
 * earlier page load that went live say nothing about this one: only the sums of the page load (source_id) that sent the failed join count. A sample with
 * media bytes proves media flowed; a round trip on the selected candidate pair is a STUN answer, so the ICE path worked; either means
 * the browser's network reached the SFU. It does not say why the join failed: Sync and media start together, so the failure code
 * the story already gives names the cause. Stats sampled while ICE was still checking prove neither.
 * @param {SweepSeatTelemetry} row
 */
function mediaPath(row) {
  const failed = new Set(row.failed_sources ?? []);
  const own = (row.media_loads ?? []).filter((load) => failed.has(load.source));
  const sum = (/** @type {"samples" | "flowing"} */ what) => own.reduce((total, load) => total + load[what], 0);
  const answered = own.find((load) => load.answered > 0 && load.rtt !== null);
  const rtt = answered ? `round trip ${Math.round(Number(answered.rtt))} ms` : "";
  const up = "so the browser's network reached the SFU";
  if (sum("flowing")) return `; its media flowed with the SFU (${count(sum("flowing"), "stats sample")} with media bytes${rtt ? `, ${rtt}` : ""}), ${up}`;
  if (rtt) return `; its ICE path to the SFU answered (${rtt}) though no media bytes flowed, ${up}`;
  return sum("samples") > 0 ? `; its media stats show no answered path to the SFU (${count(sum("samples"), "sample")}), so they don't say whether the network reached the SFU` : "";
}

/** How the join went, from what the seat's client sent while joining. @param {SweepSeatTelemetry} row */
function joinTrouble(row) {
  const http = joinHttp(row);
  return [
    ...(row.connect_failed ? [`${count(row.connect_failed, "failed Sync connect")}${(row.join_closes ?? []).length > 0 ? `, ${closes(row.join_closes ?? [])}` : ""}`] : []),
    ...(row.dial_timeouts ? [`${count(row.dial_timeouts, "Sync dial timeout")} (the Sync socket did not open in time)`] : []),
    ...dialContext(row),
    ...(http.length > 0 ? [`media HTTP ${http.join(",")}`] : []),
  ];
}

/**
 * What the client said when it left. It does not say why, so the page going hidden just before is the nearest clue: a closed or
 * switched tab hides the page first.
 * @param {SweepSeatTelemetry} row
 */
function leaving(row) {
  const lead = hiddenLead(row);
  const clue = Number.isFinite(lead) ? `, ${seconds(lead)} after its page went hidden` : "";
  return `the client chose to leave by ${at(row.leaving_at)}${clue} and did not say why`;
}

/** How long the person was away before this seat, or that the seat before it was still open. @param {SweepSeat} seat @param {SweepSeat | undefined} previous */
function away(seat, previous) {
  if (!previous?.left_at) return [];
  const gap = ms(seat.created_at) - ms(previous.left_at);
  return [gap >= 0 ? `${seconds(gap)} after the seat before it left` : `while the seat before it was still open (it left ${at(previous.left_at)})`];
}

/**
 * What Sync's own records say about a seat whose client failed to open Sync, when the read holds Sync's records at all.
 * @param {SweepSeatTelemetry} row @param {SyncSockets} sync
 */
function syncSide(row, sync) {
  if (!sync.read || !(row.connect_failed || row.dial_timeouts)) return [];
  const own = sync.sockets.get(row.participant);
  if (!own) return [sync.traced ? "Sync's traces hold no socket for this seat, so its upgrade never reached Sync" : "Sync's relayed socket records hold nothing for this seat, which does not rule out a rejection before admission"];
  const closed = own.closes.map((close) => `${close.reason} in ${close.phase}`);
  const said = [...(own.live.length > 0 ? [`saw it go live ${count(own.live.length, "time")}`] : own.reached.length > 0 ? [`authenticated it ${count(own.reached.length, "time")}`] : []), ...(closed.length > 0 ? [`closed it ${closed.join(", ")}`] : [])];
  return [`Sync logged this seat and ${said.join(" and ")}`];
}

/** How the join went: failed with a code, live, joined, or never. @param {SweepSeat} seat @param {SweepSeatTelemetry | undefined} row @param {SyncSockets} sync */
function joining(seat, row, sync) {
  const trouble = row ? [...joinTrouble(row), ...syncSide(row, sync)] : [];
  const after = trouble.length > 0 ? ` after ${trouble.join("; ")}` : "";
  if (row?.failed_at) return `failed to join by ${at(row.failed_at)} with ${(row.failed_codes ?? []).join(",") || "no code"}${after || ", and it reported no Sync trouble"}${mediaPath(row)}`;
  if (row?.live_at) return `live by ${at(row.live_at)}${after}`;
  return seat.joined_at ? `joined ${at(seat.joined_at)}${after}` : `never joined${after}`;
}

/**
 * The story of one seat. `previous` is the person's seat before it, for how long they were away.
 * @param {SweepSeat} seat
 * @param {SweepSeat | undefined} previous
 * @param {SweepSeatTelemetry | undefined} row
 * @param {SyncSockets} sync
 */
function story(seat, previous, row, sync) {
  const ended = seat.left_at ? [`left ${at(seat.left_at)} (${seat.left_reason ?? "no reason"}${row?.leaving_at ? `; ${leaving(row)}` : ""})`] : [];
  const silent = row ? [] : ["no client telemetry from this seat in the window"];
  const detail = [`made ${at(seat.created_at)}`, ...away(seat, previous), joining(seat, row, sync), ...ended, ...silent].join(", ");
  return { failed: Boolean(row?.failed_at), at_ms: ms(seat.created_at), detail };
}

/**
 * A `seat` note per seat of a person who had more than one seat or a seat that failed to join, in seat order.
 * @param {SweepSeat[]} seats one person's seats, in the order they were made
 * @param {readonly SweepSeatTelemetry[]} telemetry the Episode's telemetry
 * @param {(level: SweepFinding["level"], code: string, who: string, at_ms: number, detail: string) => SweepFinding} finding
 * @param {SyncSockets} [sync] Sync's socket records of the Episode
 * @returns {SweepFinding[]}
 */
export function seatStories(seats, telemetry, finding, sync = { read: false, traced: false, sockets: new Map() }) {
  const rows = new Map(telemetry.map((row) => [row.participant, row]));
  const stories = seats.map((seat, index) => ({ seat, ...story(seat, seats[index - 1], rows.get(participantHash(seat.participant)), sync) }));
  if (seats.length < 2 && !stories.some((one) => one.failed)) return [];
  const name = `"${seats[0].name ?? "unnamed"}"`;
  return stories.map((one) => finding("note", "seat", `${name} pt_${one.seat.participant.slice(0, 8)}`, one.at_ms, one.detail));
}
