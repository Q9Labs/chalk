// @ts-check
/**
 * What `diagnose sweep` reads, all read-only, in the shapes `diagnose call` reads for one Episode, so the one engine judges both:
 * - Postgres: the durable rows of every Episode open at some point of the window (database.mjs with a window scope): the Episode, its
 *   Tenant, seats, media sessions, journey events and Recordings.
 * - Axiom: every log row that names an Episode, from the start of the earliest of those Episodes (at most LEAD_MS before the window) to
 *   the window's end, in two queries: the call events, and the node's ten-second media stats, which are asked apart so they cannot
 *   crowd the events out of a capped answer.
 *
 * - Axiom's trace dataset: Sync's spans of each call socket that named its seat, for the network path it was on and how it closed.
 *
 * The sweep does not follow connection, journey or trace ids into rows that name no Episode; each Episode's gaps say so, and
 * `diagnose call <episode>` reads them.
 */
import { chunks, quote } from "../axiom.mjs";
import { evidenceEnd } from "./arrival.mjs";

/**
 * `from_ms` and `to_ms` choose the Episodes: those open at some point between them. Their rows are read to `to_ms` too, unless
 * `follow_until_ms` is set: then to the end of the last of them and its late uploads, never past that instant.
 * @typedef {{ from_ms: number, to_ms: number, tenant: string | null, exclude: string[], follow_until_ms?: number }} SweepWindow
 */
/** @typedef {{ source: string, blocks: boolean, what: string }} Gap */
/** @typedef {{ db: Record<string, any>[], logs: Record<string, any>[], read: { from_ms: number, to_ms: number }, gaps: Gap[] }} SweepRead */
/** @typedef {string | number | null} Time an ISO time, or epoch nanoseconds (see timeMs) */

/** An Episode that began this long before the window is read from here on; its earlier rows are a gap. */
const LEAD_MS = 6 * 3_600_000;
/** The node's media stats. */
const MEDIA_STATS = `['attributes.event'] startswith 'sfu.media.'`;

/** The gaps every Episode of a sweep has. */
export const SWEEP_GAPS = /** @type {Gap[]} */ ([{ source: "axiom", blocks: false, what: "the sweep reads only rows that name the Episode; rows reached through a connection, journey or trace id are read by diagnose call" }]);

/**
 * A time in epoch milliseconds: Postgres writes ISO text, and an aggregated Axiom `_time` is a float of epoch nanoseconds.
 * @param {Time | undefined} time
 */
export const timeMs = (time) => (typeof time === "number" ? time / 1e6 : time ? Date.parse(time) : NaN);

/** The span the log rows are read over: from the earliest Episode's start (at most LEAD_MS early) to the window's end, or past it with `follow_until_ms`. @param {SweepWindow} window @param {readonly Record<string, any>[]} db */
export function readSpan(window, db) {
  const episodes = db.filter((row) => row.event === "db.episode");
  const starts = episodes.map((row) => Date.parse(row._time));
  const earliest = starts.reduce((low, start) => Math.min(low, start), window.from_ms);
  const until = window.follow_until_ms;
  const ends = until === undefined ? [] : episodes.map((row) => evidenceEnd(row.ended_at, until));
  return { from_ms: Math.max(earliest, window.from_ms - LEAD_MS), to_ms: ends.reduce((high, end) => Math.max(high, end), window.to_ms) };
}

/**
 * The two log queries, each limited to the window's Tenants. A read that follows its Episodes can run for hours past the window, so it
 * names them and never pays for the rows of later calls.
 * @param {SweepWindow} window @param {readonly Record<string, any>[]} db
 */
export function sweepQueries({ tenant, exclude, follow_until_ms }, db = []) {
  const tenants = `${tenant === null ? "" : ` and ['attributes.tenant_id'] == ${quote(tenant)}`}${exclude.length === 0 ? "" : ` and ['attributes.tenant_id'] !in (${exclude.map(quote).join(", ")})`}`;
  const ids = db.filter((row) => row.event === "db.episode").map((row) => quote(String(row.episode_id)));
  const named = follow_until_ms === undefined ? ["isnotempty(['attributes.episode_id'])"] : chunks(ids).map((part) => `['attributes.episode_id'] in (${part.join(", ")})`);
  return named.flatMap((which) => [`where ${which}${tenants} and not (${MEDIA_STATS})`, `where ${which}${tenants} and ${MEDIA_STATS}`]);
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
  const db = database.filter((row) => open.has(row.episode_id));
  const read = readSpan(window, db);
  const logs = rows.filter((row) => !String(row.event ?? "").startsWith("db.") && wanted(row) && Date.parse(row._time) >= read.from_ms && Date.parse(row._time) <= read.to_ms);
  return { db, logs, read, gaps: SWEEP_GAPS };
}

/**
 * Sync's spans of the call sockets in the window. The whiteboard has a socket of its own, which is left out.
 * @param {SweepWindow} window
 */
export function socketQuery({ tenant, exclude }) {
  const of = "tostring(['attributes.custom']['tenant_id'])";
  const tenants = `${tenant === null ? "" : ` and ${of} == ${quote(tenant)}`}${exclude.length === 0 ? "" : ` and ${of} !in (${exclude.map(quote).join(", ")})`}`;
  return `where name in ('sync.websocket.authenticated', 'sync.websocket.closed') and tostring(['attributes.custom']['protocol']) != 'whiteboard-v1'${tenants} | project _time, name, ['service.name'], ['attributes.custom']`;
}
