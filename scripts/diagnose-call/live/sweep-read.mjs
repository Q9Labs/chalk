// @ts-check
/**
 * What `diagnose sweep` reads, all read-only, in the shapes `diagnose call` reads for one Episode, so the one engine judges both:
 * - Postgres: the durable rows of every Episode open at some point of the window (database.mjs with a window scope): the Episode, its
 *   Tenant, seats, media sessions, journey events and Recordings.
 * - Axiom: every log row that names an Episode, from the start of the earliest of those Episodes (at most LEAD_MS before the window) to
 *   the window's end, in two queries: the call events, and the node's ten-second media stats, which are asked apart so they cannot
 *   crowd the events out of a capped answer.
 *
 * The sweep does not follow connection, journey or trace ids into rows that name no Episode, and does not read Sync's spans; each
 * Episode's gaps say so, and `diagnose call <episode>` reads them.
 */
import { quote } from "../axiom.mjs";

/** @typedef {{ from_ms: number, to_ms: number, tenant: string | null, exclude: string[] }} SweepWindow */
/** @typedef {{ source: string, blocks: boolean, what: string }} Gap */
/** @typedef {{ db: Record<string, any>[], logs: Record<string, any>[], read: { from_ms: number, to_ms: number }, gaps: Gap[] }} SweepRead */
/** @typedef {string | number | null} Time an ISO time, or epoch nanoseconds (see timeMs) */

/** An Episode that began this long before the window is read from here on; its earlier rows are a gap. */
const LEAD_MS = 6 * 3_600_000;
/** The node's media stats. */
const MEDIA_STATS = `['attributes.event'] startswith 'sfu.media.'`;

/** The gaps every Episode of a sweep has. */
export const SWEEP_GAPS = /** @type {Gap[]} */ ([{ source: "axiom", blocks: false, what: "the sweep reads only rows that name the Episode; rows reached through a connection, journey or trace id, and Sync's spans, are read by diagnose call" }]);

/**
 * A time in epoch milliseconds: Postgres writes ISO text, and an aggregated Axiom `_time` is a float of epoch nanoseconds.
 * @param {Time | undefined} time
 */
export const timeMs = (time) => (typeof time === "number" ? time / 1e6 : time ? Date.parse(time) : NaN);

/** The span the log rows are read over: from the earliest Episode's start (at most LEAD_MS early) to the window's end. @param {SweepWindow} window @param {readonly Record<string, any>[]} db */
export function readSpan(window, db) {
  const starts = db.filter((row) => row.event === "db.episode").map((row) => Date.parse(row._time));
  const earliest = starts.reduce((low, start) => Math.min(low, start), window.from_ms);
  return { from_ms: Math.max(earliest, window.from_ms - LEAD_MS), to_ms: window.to_ms };
}

/** The two log queries, each limited to the window's Tenants. @param {SweepWindow} window */
export function sweepQueries({ tenant, exclude }) {
  const tenants = `${tenant === null ? "" : ` and ['attributes.tenant_id'] == ${quote(tenant)}`}${exclude.length === 0 ? "" : ` and ['attributes.tenant_id'] !in (${exclude.map(quote).join(", ")})`}`;
  const named = `where isnotempty(['attributes.episode_id'])${tenants}`;
  return [`${named} and not (${MEDIA_STATS})`, `${named} and ${MEDIA_STATS}`];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
/** The Episode a log row names, flat or nested. @param {Record<string, any>} row */
const episodeOf = (row) => row.attributes?.episode_id ?? row["attributes.episode_id"];

/**
 * Episodes the log rows name inside the window that the database read did not return: a call that ended before the window and whose
 * client reported after it (a stuck-audio report uploads late). The sweep reads their durable rows by id and judges them too.
 * Only rows inside the asked window count, not the earlier span read for long Episodes.
 * @param {SweepWindow} window @param {readonly Record<string, any>[]} db @param {readonly Record<string, any>[]} logs
 */
export function lateEpisodes(window, db, logs) {
  const known = new Set(db.filter((row) => row.event === "db.episode").map((row) => row.episode_id));
  const named = logs.filter((row) => timeMs(row._time) >= window.from_ms && timeMs(row._time) <= window.to_ms).map(episodeOf);
  return [...new Set(named)].filter((id) => typeof id === "string" && UUID.test(id) && !known.has(id));
}

/**
 * The window's rows from a file of JSON lines (a local stack's log, or a fixture of raw Axiom rows and database.mjs rows), so the
 * sweep runs offline on the same rows it reads live.
 * @param {readonly Record<string, any>[]} rows @param {SweepWindow} window
 * @returns {SweepRead}
 */
export function fileSweep(rows, window) {
  const tenantOf = (/** @type {Record<string, any>} */ row) => row.attributes?.tenant_id ?? row.tenant_id;
  const wanted = (/** @type {Record<string, any>} */ row) => (window.tenant === null || tenantOf(row) === window.tenant) && !window.exclude.includes(tenantOf(row));
  const database = rows.filter((row) => String(row.event ?? "").startsWith("db."));
  const open = new Set(database.filter((row) => row.event === "db.episode" && wanted(row) && Date.parse(row._time) < window.to_ms && (row.ended_at ? Date.parse(row.ended_at) : Infinity) >= window.from_ms).map((row) => row.episode_id));
  const logRows = rows.filter((row) => !String(row.event ?? "").startsWith("db.") && wanted(row));
  for (const id of lateEpisodes(
    window,
    database.filter((row) => open.has(row.episode_id)),
    logRows,
  ))
    open.add(id);
  const db = database.filter((row) => open.has(row.episode_id));
  const read = readSpan(window, db);
  const logs = logRows.filter((row) => Date.parse(row._time) >= read.from_ms && Date.parse(row._time) <= read.to_ms);
  return { db, logs, read, gaps: SWEEP_GAPS };
}
