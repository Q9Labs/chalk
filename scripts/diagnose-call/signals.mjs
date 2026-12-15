// @ts-check
/**
 * What each seat's own client telemetry says about its connection and its join, as findings:
 * - `reconnect` (degraded): the client reconnected Sync or its media, told by mechanism, with each outage it reported and the platform
 *   change just before an attempt (the browser went offline, the tab was hidden), the likely trigger.
 * - `sync_socket_closed` (degraded): a Sync socket closed with a code other than 1000 or 1001. A 1012 the client reopened from is Sync's
 *   planned restart (its age limit, or a deploy), not a fault.
 * - `tcp_fallback` (degraded): media ran over TCP, direct or to a TURN relay over TCP or TLS, so loss turns into delay.
 * - `high_rtt` (degraded): the seat's median round trip is above the call verdict's healthy one.
 * - `telemetry_refused` (note): uploads the API refused for the seat (`participant_gone` is a seat that had already left).
 * - `never_arrived` (degraded), `mic_denied_loop` (broken) and `sync_join_loop` (broken), per person (live/arrival.mjs).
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
const STAGES = { never_arrived: "joining", mic_denied_loop: "joining", sync_join_loop: "joining", seat: "joining" };
/** What each reconnect mechanism reconnected, as the finding says it. */
const MECHANISMS = { sync_reconnect: "Sync", sync_digest: "Sync's state (a digest resync)", media_reconnect: "media", ice_restart: "media with an ICE restart" };
/** The platform change before an attempt, as the clue the finding gives. */
const CLUES = {
  offline: "after the browser went offline",
  online: "as the browser came back online",
  hidden: "after the tab was hidden",
  background: "after the app went to the background",
  visible: "as the tab came back into view",
  foreground: "as the app came back to the foreground",
};

/** Each value with its count. @param {string[]} values */
const tally = (values) => [...Map.groupBy(values, (value) => value)].map(([value, all]) => `${value}x${all.length}`).join(" ");

const secs = (/** @type {number} */ ms) => `${(ms / 1000).toFixed(1)} s`;
const times = (/** @type {number} */ n) => `${n} ${n === 1 ? "time" : "times"}`;

/**
 * What the seat's reconnects were, one clause per mechanism: `reconnected Sync 2 times (outages 4.3 s, 2.8 s; all after the browser
 * went offline) and tried to reconnect media 3 times and reported 1 success`. The SDK reports each retry as an attempt, so one outage
 * can take several attempts and report one success.
 * @param {SeatTelemetry} sums
 */
export function reconnectText(sums) {
  const done = Map.groupBy(sums.recovered, (one) => one.mechanism);
  const clauses = [...Map.groupBy(sums.recovery_attempts, (one) => one.mechanism)].map(([mechanism, attempts]) => {
    const label = MECHANISMS[/** @type {keyof typeof MECHANISMS} */ (mechanism)] ?? `its connection (mechanism ${mechanism === "unknown" ? "not reported" : mechanism})`;
    const back = done.get(mechanism) ?? [];
    const outages = back.flatMap((one) => (one.outage_ms === null ? [] : [secs(one.outage_ms)]));
    const clues = [
      ...Map.groupBy(
        attempts.filter((one) => one.clue in CLUES),
        (one) => one.clue,
      ),
    ].map(([clue, all]) => `${all.length === attempts.length ? (all.length === 1 ? "" : "all ") : `${all.length} `}${CLUES[/** @type {keyof typeof CLUES} */ (clue)]}`);
    const extra = [...(outages.length > 0 ? [`${outages.length === 1 ? "outage" : "outages"} ${outages.join(", ")}`] : []), ...clues];
    const all = back.length >= attempts.length;
    const came = all ? "" : back.length === 0 ? " and reported no success" : ` and reported ${back.length} ${back.length === 1 ? "success" : "successes"}`;
    return `${all ? "reconnected" : "tried to reconnect"} ${label} ${times(attempts.length)}${came}${extra.length > 0 ? ` (${extra.join("; ")})` : ""}`;
  });
  return clauses.join(" and ");
}

/**
 * Sync's records of a socket that named its seat. The facts the API relays to the log store say the seat went live or closed, and
 * Sync writes them only after admission and recovery. The spans in the trace store come earlier: `sync.websocket.authenticated` once
 * the token named the seat, before admission (so a socket can still close with dependency_unavailable after it), and
 * `sync.websocket.closed` for any authenticated socket.
 */
const LIVE_FACT = "sync.socket.live";
const AUTH_SPAN = "sync.websocket.authenticated";
const SYNC_CLOSED = { fact: "sync.socket.closed", span: "sync.websocket.closed" };
const SYNC_RECORDS = new Set([LIVE_FACT, AUTH_SPAN, ...Object.values(SYNC_CLOSED)]);

/**
 * Every seat's Sync socket records by Participant hash, whether the Episode's rows hold any, and whether they hold Sync's traces.
 * Only a live fact says the seat went live; an authenticated span says the socket reached Sync and nothing more. A seat's closing
 * facts and spans tell the same sockets, so its facts count when it has any and its spans otherwise. The sweep reads only the facts,
 * `diagnose call` both.
 * @param {readonly any[]} rows the Episode's rows
 * @returns {import("./live/arrival.mjs").SyncSockets}
 */
export function syncSockets(rows) {
  const own = rows.filter((row) => row.participant && SYNC_RECORDS.has(row.event));
  const pick = (/** @type {any[]} */ all, /** @type {{ fact: string, span: string }} */ names) => {
    const facts = all.filter((row) => row.event === names.fact);
    return facts.length > 0 ? facts : all.filter((row) => row.event === names.span);
  };
  const sockets = new Map(
    [...Map.groupBy(own, (row) => /** @type {string} */ (row.participant))].map(([hash, all]) => [
      hash,
      {
        reached: all.filter((row) => row.event === AUTH_SPAN).map((row) => /** @type {number} */ (row.time)),
        live: all.filter((row) => row.event === LIVE_FACT).map((row) => /** @type {number} */ (row.time)),
        closes: pick(all, SYNC_CLOSED).map((row) => ({ time: /** @type {number} */ (row.time), reason: String(attr(row, "sync_close_reason") ?? attr(row, "reason") ?? "?"), phase: String(attr(row, "socket_phase") ?? attr(row, "phase") ?? "?") })),
      },
    ]),
  );
  return { read: own.length > 0, traced: rows.some((row) => String(row.event).startsWith("sync.websocket.")), sockets };
}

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
            reconnectText(sums),
            "reconnecting",
            rows.filter((row) => ["recovery_attempt", "recovery_succeeded"].includes(String(attr(row, "type")))),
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
  const sync = syncSockets(call.rows);
  return [
    ...telemetry.flatMap((sums) => connectionFindings(sums, rowsOf.get(sums.participant) ?? [], healthyRtt)),
    ...peopleOf(seats).flatMap((person) => {
      const make = personMaker(person, call.rows, start);
      return [...arrivalFindings(person, telemetry, make, covers, sync), ...seatStories(person, telemetry, make, sync)];
    }),
  ];
}
