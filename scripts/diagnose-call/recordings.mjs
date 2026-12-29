// @ts-check
/**
 * What happened to the Episode's Recordings, from their Postgres rows:
 * - `recording_failed` (broken): the Recording failed, with its failure code and each job's state.
 * - `nobody_published` (note): there was nothing to record, which is the call's shape and not a fault. Newer rows say so themselves
 *   (`nothing_to_record`). Older ones carry the code of a real failure: the recorder found no media (`capture_empty`), or the capture
 *   stopped before any recorder claimed it (`capture_stopped_before_completion` with no attempt made). Those are a note only when the
 *   node's rows prove no one had a microphone, camera or screen on, not even for a second. Without that proof they stay a fault, and
 *   so they do when the read stopped before the Episode did: someone may have turned a microphone on after it.
 * - `recording_not_completed` (degraded): a Recording still not completed an hour after its Episode ended, unless it is an on-demand
 *   Tenant's capture waiting in `capture_complete` for someone to ask for its render.
 */
import { cause, finding } from "./finding.mjs";
import { attr } from "./rows.mjs";

/** A Recording still not completed this long after its Episode ended is reported. */
const RECORDING_DUE_MS = 3_600_000;

/** @typedef {{ kind: string, state: string, error_code?: string | null, attempt_count?: number | null }} Job */

/** @param {any} row @returns {Job[]} */
const jobsOf = (row) => {
  const jobs = attr(row, "jobs");
  return Array.isArray(jobs) ? jobs : [];
};

/** @param {Job[]} jobs */
const jobText = (jobs) => jobs.map((job) => `${job.kind}=${job.state}${job.error_code ? `(${job.error_code})` : ""}`).join(" ") || "none";

/**
 * Whether the node logged every media session the database knows, of the seats asked for or of the whole call. Only then does a
 * publication that is not in the rows mean that there was none.
 * @param {any} call @param {(participant: string) => boolean} [asked]
 */
export function nodeLogged(call, asked = () => true) {
  const sessions = call.rows.filter((/** @type {any} */ row) => row.event === "db.media_session" && asked(row.participant));
  return call.rows.some((/** @type {any} */ row) => row.source === "sfu") && sessions.every((/** @type {any} */ row) => call.nodeEvents(row.connection).length > 0);
}

/**
 * Whether the rows prove that no one had anything on: the node logged every media session, no publication started in any of them,
 * and no client sent a byte.
 * @param {any} call
 */
export function provedQuiet(call) {
  return nodeLogged(call) && !call.rows.some((/** @type {any} */ row) => row.event === "sfu.publication.started" || (row.event === "sdk.call_stats" && Number(attr(row, "send_bitrate_kbps") ?? 0) > 0));
}

/** The failure codes an empty call can end with, unless a recorder took the capture and then stopped short. @param {any} row */
function mayBeEmpty(row) {
  const code = attr(row, "failure_code");
  return code === "capture_empty" || (code === "capture_stopped_before_completion" && jobsOf(row).every((job) => job.kind !== "capture" || Number(job.attempt_count ?? 0) === 0));
}

/**
 * @param {any} call
 * @param {number} now
 * @param {boolean} whole whether the rows were read from before the first seat to the end of the Episode
 */
export function recordingFindings(call, now, whole) {
  const ended = Date.parse(String(attr(call.episode ?? { attrs: {} }, "ended_at") ?? ""));
  return call.rows
    .filter((row) => row.event === "db.recording")
    .flatMap((row) => {
      const id = String(attr(row, "recording_id") ?? row.id);
      const status = String(attr(row, "status"));
      const jobs = jobsOf(row);
      const make = (/** @type {string} */ kind, /** @type {string} */ text, /** @type {string} */ side) => ({ ...finding(kind, undefined, row.time, row.time, text, cause(text, "recording", side), [row]), recording: id, who: `recording ${id}` });
      if (attr(row, "failure_code") === "nothing_to_record" || (status === "failed" && mayBeEmpty(row) && whole && provedQuiet(call))) return [make("nobody_published", "there was nothing to record: no one had a microphone, camera or screen on", "unknown")];
      if (status === "failed") return [make("recording_failed", `the Recording failed: ${attr(row, "failure_code") ?? "no failure code"}; jobs ${jobText(jobs)}`, "recorder")];
      const awaitingRender = attr(row, "pipeline_state") === "capture_complete" && attr(row, "render_mode") !== "automatic";
      if (["completed", "deleted"].includes(status) || awaitingRender || !Number.isFinite(ended) || now - ended < RECORDING_DUE_MS) return [];
      return [make("recording_not_completed", `the Recording is still ${status} ${Math.round((now - ended) / 3_600_000)} h after the Episode ended; jobs ${jobText(jobs)}`, "recorder")];
    });
}
