// @ts-check
/**
 * What happened to the Episode's Recordings, from their Postgres rows:
 * - `recording_failed` (broken): the Recording failed, with its failure code and each job's state.
 * - `nobody_published` (note): the capture stopped before any recorder claimed it (`capture_stopped_before_completion` with no
 *   attempt made) in an Episode where no one ever published media, so there was nothing to record. That is the call's shape, not a fault;
 *   it needs proof that no one published (nobodyPublished), else the failure stays `recording_failed`.
 * - `recording_not_completed` (degraded): a Recording still not completed an hour after its Episode ended, unless it is an on-demand
 *   Tenant's capture waiting in `capture_complete` for someone to ask for its render.
 */
import { cause, finding } from "./finding.mjs";
import { attr } from "./rows.mjs";

/** A Recording still not completed this long after its Episode ended is reported. */
const RECORDING_DUE_MS = 3_600_000;
const STOPPED_BEFORE_CLAIM = "capture_stopped_before_completion";

/** @typedef {{ kind: string, state: string, error_code?: string | null, attempt_count?: number | null }} Job */

/** @param {any} row @returns {Job[]} */
const jobsOf = (row) => {
  const jobs = attr(row, "jobs");
  return Array.isArray(jobs) ? jobs : [];
};

/** @param {Job[]} jobs */
const jobText = (jobs) => jobs.map((job) => `${job.kind}=${job.state}${job.error_code ? `(${job.error_code})` : ""}`).join(" ") || "none";

/**
 * No one published media in the Episode: Postgres says no seat ever joined, or the log rows cover the whole Episode and hold no node
 * publication and no client stats that sent anything. Without that coverage (past log retention, a failed read, a sweep that began
 * after the Episode did) an absence of publications proves nothing, so the failure stays a failure.
 * @param {{ rows: readonly any[], episode?: any }} call @param {(made: number) => boolean} covers
 */
function nobodyPublished(call, covers) {
  const seats = call.rows.filter((row) => row.event === "db.participant");
  if (seats.length > 0 && seats.every((seat) => !attr(seat, "joined_at") && !attr(seat, "first_joined_at"))) return true;
  if (!call.episode || !covers(call.episode.time)) return false;
  return !call.rows.some((row) => row.event === "sfu.publication.started" || (row.event === "sdk.call_stats" && Number(attr(row, "send_bitrate_kbps") ?? 0) > 0));
}

/** The capture stopped before any recorder took it: the failure code, and no capture attempt made when the job says. @param {any} row */
function stoppedBeforeClaim(row) {
  if (attr(row, "failure_code") !== STOPPED_BEFORE_CLAIM) return false;
  return jobsOf(row).every((job) => job.kind !== "capture" || job.attempt_count === undefined || job.attempt_count === null || Number(job.attempt_count) === 0);
}

/**
 * @param {{ rows: readonly any[], episode?: any }} call
 * @param {number} now
 * @param {(made: number) => boolean} covers whether the log rows cover the Episode from `made` to its end
 */
export function recordingFindings(call, now, covers) {
  const ended = Date.parse(String(attr(call.episode ?? { attrs: {} }, "ended_at") ?? ""));
  return call.rows
    .filter((row) => row.event === "db.recording")
    .flatMap((row) => {
      const id = String(attr(row, "recording_id") ?? row.id);
      const status = String(attr(row, "status"));
      const jobs = jobsOf(row);
      const make = (/** @type {string} */ kind, /** @type {string} */ text, /** @type {string} */ side) => ({ ...finding(kind, undefined, row.time, row.time, text, cause(text, "recording", side), [row]), recording: id, who: `recording ${id}` });
      if (status === "failed" && stoppedBeforeClaim(row) && nobodyPublished(call, covers)) return [{ ...make("nobody_published", "the capture stopped before any recorder claimed it, and no one published media to record", "unknown"), benign: true }];
      if (status === "failed") return [make("recording_failed", `the Recording failed: ${attr(row, "failure_code") ?? "no failure code"}; jobs ${jobText(jobs)}`, "recorder")];
      const awaitingRender = attr(row, "pipeline_state") === "capture_complete" && attr(row, "render_mode") !== "automatic";
      if (["completed", "deleted"].includes(status) || awaitingRender || !Number.isFinite(ended) || now - ended < RECORDING_DUE_MS) return [];
      return [make("recording_not_completed", `the Recording is still ${status} ${Math.round((now - ended) / 3_600_000)} h after the Episode ended; jobs ${jobText(jobs)}`, "recorder")];
    });
}
