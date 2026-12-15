// @ts-check
/**
 * Each seat's client telemetry summed from the Episode's rows: who the browser was (OS, family, country), its round trip and TCP
 * samples, Sync socket closes that were not clean, uploads the API refused, how its join went (failed Sync connects, dial timeouts, the
 * code it gave up with, the Sync host each failed dial went to, dials made while the browser said it was offline, its network) and its
 * lifecycle on its own clock (live, leaving, hidden, media HTTP errors, microphone denials, reconnect attempts), plus each page load's
 * media sums. seat-story.mjs, arrival.mjs and signals.mjs read these sums.
 *
 * The join sums take only rows the client sent while its state was `joining`, so a call that dropped after it went live is not a
 * failed join. A legacy row's time is when the API received its upload, so each time is a latest bound; the client's own `elapsed_ms`,
 * read as `<source_id>:<elapsed_ms>`, orders and spaces its events. A reconnect attempt counts once: the SDK reports an ICE restart
 * when it starts and again with outcome=failed when it fails, one attempt at a time, so only a failure with no start before it adds one.
 * Each attempt keeps its mechanism (`sync_reconnect`, `media_reconnect`, `ice_restart`, `sync_digest`) and the platform change that
 * came just before it on the same page load's clock (the browser going offline or back online, the tab hidden or shown), and each
 * `recovery_succeeded` keeps its mechanism and outage.
 */
import { attr } from "./rows.mjs";

/** @typedef {{ source: string, samples: number, flowing: number, answered: number, rtt: number | null }} MediaLoad one page load's media stats */
/** @typedef {ReturnType<typeof sumsOf>} SeatTelemetry */
/** @typedef {{ mechanism: string, clue: string }} RecoveryAttempt one reconnect attempt and the platform change just before it ("" for none) */
/** @typedef {{ mechanism: string, outage_ms: number | null }} RecoveryDone one reconnect that came back, and how long the outage was */

/** A platform change this soon before a reconnect attempt, on the same page load's clock, is the likely trigger. */
const CLUE_MS = 5_000;

/** The client fields the sums read, by the name each sum gives it. */
const TEXT = {
  type: "type",
  outcome: "outcome",
  state: "state",
  gap: "gap",
  os: "client_os",
  family: "client_family",
  country: "country",
  connection: "connection_type",
  relay: "relay_protocol",
  mechanism: "mechanism",
  close_code: "close_code",
  code: "code",
  http_status: "http_status",
  platform: "platform_state",
  device: "device_kind",
  permission: "permission_state",
  host: "sync_host",
  online: "online",
  source: "source_id",
};

const toNumber = (/** @type {string} */ text) => (text === "" || !Number.isFinite(Number(text)) ? null : Number(text));
const iso = (/** @type {number | null} */ at) => (at === null || !Number.isFinite(at) ? null : new Date(at).toISOString());
const minOf = (/** @type {number[]} */ values) => values.reduce((low, value) => Math.min(low, value), Infinity);
const maxOf = (/** @type {number[]} */ values) => values.reduce((high, value) => Math.max(high, value), -Infinity);
const setOf = (/** @type {string[]} */ values, /** @type {number} */ cap) => [...new Set(values.filter((value) => value !== ""))].slice(0, cap);
const median = (/** @type {number[]} */ values) => (values.length === 0 ? null : values.toSorted((a, b) => a - b)[Math.max(0, Math.ceil(values.length / 2) - 1)]);
const fin = (/** @type {number} */ value) => (Number.isFinite(value) ? value : null);

/** One telemetry row with the fields the sums read, or null for a row that is not client telemetry. @param {any} row */
function telemetryRow(row) {
  const accepted = row.event === "sdk.telemetry" || row.event === "sdk.call_stats";
  if ((!accepted && row.event !== "sdk.telemetry.rejected") || !row.participant) return null;
  const text = (/** @type {string} */ name) => {
    const value = attr(row, name);
    return value === undefined || value === null ? "" : String(value);
  };
  const fields = /** @type {Record<keyof typeof TEXT, string>} */ (Object.fromEntries(Object.entries(TEXT).map(([name, field]) => [name, text(field)])));
  const recovery = accepted && fields.type === "recovery_attempt";
  return {
    ...fields,
    time: /** @type {number} */ (row.time),
    participant: /** @type {string} */ (row.participant),
    accepted,
    rtt: toNumber(text("rtt_ms")),
    elapsed: toNumber(text("elapsed_ms")),
    outage: toNumber(text("outage_ms")),
    clock: `${fields.source}:${text("elapsed_ms")}`,
    net: `${text("network_type")}/${text("effective_type")}`,
    rejected: accepted ? "" : text("reason"),
    dial_key: `${fields.source}:${text("attempt") === "" ? text("event_id") : text("attempt")}`,
    flowing: (toNumber(text("send_bitrate_kbps")) ?? 0) > 0 || (toNumber(text("recv_bitrate_kbps")) ?? 0) > 0,
    attempt: recovery && fields.outcome !== "failed",
    failed: recovery && fields.outcome === "failed",
    succeeded: accepted && fields.type === "recovery_succeeded",
    joining: accepted && fields.state === "joining",
    dial: fields.type === "sync_connect_failed" || fields.type === "sync_dial_timeout",
    sample: accepted && fields.type === "call_stats" && fields.gap === "",
  };
}

/** @typedef {NonNullable<ReturnType<typeof telemetryRow>>} TelemetryRow */

/** A Sync socket close other than a clean one (1000 normal, 1001 going away). */
export const abnormalClose = (/** @type {string} */ code) => !["1000", "1001"].includes(code);

/** The row tests the sums name, one per sum. */
const IS = {
  abnormal: (/** @type {TelemetryRow} */ row) => row.accepted && row.type === "sync_socket_close" && abnormalClose(row.close_code),
  dialing: (/** @type {TelemetryRow} */ row) => row.joining && row.dial,
  failedJoin: (/** @type {TelemetryRow} */ row) => row.joining && row.type === "connection_failed",
  live: (/** @type {TelemetryRow} */ row) => row.accepted && row.type === "state_changed" && row.state === "live",
  leaving: (/** @type {TelemetryRow} */ row) => row.accepted && row.type === "state_changed" && row.state === "leaving",
  hidden: (/** @type {TelemetryRow} */ row) => row.accepted && row.type === "platform_changed" && row.platform === "hidden",
  platform: (/** @type {TelemetryRow} */ row) => row.accepted && row.type === "platform_changed" && row.platform !== "" && row.elapsed !== null,
  mediaHttp: (/** @type {TelemetryRow} */ row) => row.accepted && row.type === "media_http_error" && row.http_status !== "",
  micDenied: (/** @type {TelemetryRow} */ row) => row.accepted && row.type === "device_failed" && row.device === "microphone" && row.permission === "denied",
  tcp: (/** @type {TelemetryRow} */ row) => row.connection === "tcp" || ["tcp", "tls"].includes(row.relay),
};

/** Who the seat's browser was and how its media went. @param {TelemetryRow[]} all */
function deviceSums(all) {
  const rtts = all.flatMap((row) => (row.rtt === null ? [] : [row.rtt]));
  const samples = all.filter((row) => row.sample);
  const abnormal = all.filter(IS.abnormal);
  const rejected = all.filter((row) => row.rejected !== "");
  const times = all.map((row) => row.time);
  return {
    rows: all.length,
    os: setOf(
      all.map((row) => row.os),
      3,
    ),
    family: setOf(
      all.map((row) => row.family),
      3,
    ),
    country: setOf(
      all.map((row) => row.country),
      3,
    ),
    first: iso(minOf(times)),
    last: iso(maxOf(times)),
    rtt_p50: median(rtts),
    rtt_max: fin(maxOf(rtts)),
    stats: samples.length,
    tcp: samples.filter(IS.tcp).length,
    abnormal_closes: abnormal.map((row) => row.close_code),
    rejected: rejected.map((row) => row.rejected),
  };
}

/** How the seat's join went, from rows the client sent while it was joining. @param {TelemetryRow[]} all */
function joinSums(all) {
  const dialing = all.filter(IS.dialing);
  const failed = all.filter(IS.failedJoin);
  return {
    connect_failed: all.filter((row) => row.joining && row.type === "sync_connect_failed").length,
    dial_timeouts: all.filter((row) => row.joining && row.type === "sync_dial_timeout").length,
    join_closes: all.filter((row) => row.joining && row.type === "sync_connect_failed" && row.close_code !== "").map((row) => row.close_code),
    sync_hosts: setOf(
      dialing.map((row) => row.host),
      3,
    ),
    offline_dials: new Set(dialing.filter((row) => row.online === "false").map((row) => row.dial_key)).size,
    failed_sources: setOf(
      failed.map((row) => row.source),
      20,
    ),
    networks: setOf(
      dialing.map((row) => row.net).filter((net) => net !== "/"),
      3,
    ),
    failed_at: iso(minOf(failed.map((row) => row.time))),
    failed_codes: setOf(
      failed.map((row) => row.code),
      3,
    ),
  };
}

/**
 * The platform change that came last at or before a reconnect attempt, within CLUE_MS on the same page load's clock, or "".
 * @param {TelemetryRow} attempt @param {TelemetryRow[]} changes the seat's platform changes
 */
function clueOf(attempt, changes) {
  if (attempt.elapsed === null) return "";
  const elapsed = attempt.elapsed;
  const near = changes.filter((change) => change.source === attempt.source && Number(change.elapsed) <= elapsed && elapsed - Number(change.elapsed) <= CLUE_MS);
  return near.toSorted((a, b) => Number(a.elapsed) - Number(b.elapsed)).at(-1)?.platform ?? "";
}

/** Each reconnect attempt with its mechanism and the platform change just before it. @param {TelemetryRow[]} all @returns {RecoveryAttempt[]} */
function recoveryAttempts(all) {
  const changes = all.filter(IS.platform);
  const attempts = all.filter((row) => row.attempt).map((row) => ({ mechanism: row.mechanism || "unknown", clue: clueOf(row, changes) }));
  const times = (/** @type {(row: TelemetryRow) => boolean} */ test) => all.filter(test).map((row) => row.time);
  const iceStart = minOf(times((row) => row.attempt && row.mechanism === "ice_restart"));
  const iceFail = minOf(times((row) => row.failed && row.mechanism === "ice_restart"));
  return Number.isFinite(iceFail) && iceFail < iceStart ? [...attempts, { mechanism: "ice_restart", clue: "" }] : attempts;
}

/** The seat's lifecycle on its own clock. @param {TelemetryRow[]} all */
function lifeSums(all) {
  const times = (/** @type {(row: TelemetryRow) => boolean} */ test) => all.filter(test).map((row) => row.time);
  const clocks = (/** @type {(row: TelemetryRow) => boolean} */ test) => all.filter(test).map((row) => row.clock);
  const attempts = recoveryAttempts(all);
  return {
    live_at: iso(minOf(times(IS.live))),
    lives: clocks(IS.live),
    leaving_at: iso(minOf(times(IS.leaving))),
    leavings: clocks(IS.leaving),
    hidden_at: iso(maxOf(times(IS.hidden))),
    hiddens: clocks(IS.hidden),
    hidden_count: all.filter(IS.hidden).length,
    media_http: all.filter(IS.mediaHttp).map((row) => `${row.clock}:${row.http_status}`),
    mic_denied: all.filter(IS.micDenied).length,
    recoveries: attempts.length,
    recovery_attempts: attempts,
    /** @type {RecoveryDone[]} */
    recovered: all.filter((row) => row.succeeded).map((row) => ({ mechanism: row.mechanism || "unknown", outage_ms: row.outage })),
  };
}

/** Each page load's media sums: samples, samples with media bytes, samples with a round trip, and the median round trip. @param {TelemetryRow[]} all @returns {MediaLoad[]} */
function mediaLoads(all) {
  return [
    ...Map.groupBy(
      all.filter((row) => row.sample),
      (row) => row.source,
    ),
  ].map(([source, samples]) => {
    const rtts = samples.flatMap((row) => (row.rtt === null ? [] : [row.rtt]));
    return { source, samples: samples.length, flowing: samples.filter((row) => row.flowing).length, answered: rtts.length, rtt: median(rtts) };
  });
}

/** @param {string} participant @param {TelemetryRow[]} all */
const sumsOf = (participant, all) => ({ participant, ...deviceSums(all), ...joinSums(all), ...lifeSums(all), media_loads: mediaLoads(all) });

/** One row of sums per seat (by Participant hash) that sent any client telemetry. @param {readonly any[]} rows the Episode's normalized rows */
export function seatTelemetry(rows) {
  const telemetry = rows.flatMap((row) => telemetryRow(row) ?? []).sort((a, b) => a.time - b.time);
  return [...Map.groupBy(telemetry, (row) => row.participant)].map(([participant, all]) => sumsOf(participant, all));
}
