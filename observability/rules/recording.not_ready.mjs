// @ts-check
// fallow-ignore-file complexity -- the rule branches on every kind of evidence; its fixtures and recording-cases.test.mjs cover each branch, which the CRAP estimate cannot see.
/**
 * recording.not_ready: a capture or render job that ended without a recording. Postgres says how the job ended; for a capture the API
 * failed as empty, the recorder's own report says whether it accepted packets and committed none. The recorder counts only packets
 * its assembler accepted (apps/api/internal/recorderworker/capture_summary.go), so zero accepted packets leaves open whether media
 * reached it: packets dropped after a track rebind are not counted.
 */

/** @typedef {import("../../scripts/diagnose-call/proof/profile.mjs").Declaration} Declaration */
/** @typedef {import("../../scripts/diagnose-call/proof/profile.mjs").DecideInput} DecideInput */
/** @typedef {import("../../scripts/diagnose-call/proof/profile.mjs").Decision} Decision */
/** @typedef {import("../../scripts/diagnose-call/proof/evidence.mjs").Observation} Observation */

export const symptom = "recording.not_ready";

export const expected = "a recorder claims the capture job, commits media and succeeds, and the render job succeeds";

/** The API logs a capture's empty report after the job row commits, so it lands just after the job ended. */
export const settle_ms = 60_000;

/** @param {Declaration} declaration */
export const applies = (declaration) => declaration.kind === "job" && (declaration.job_kind === "capture" || declaration.job_kind === "render");

/** @param {Readonly<Observation>} o @param {string} text */
const fact = (o, text) => ({ text, evidence: [o.id], window: o.window, absent: null });

/**
 * @param {Readonly<Observation>} job
 * @param {{ hop: string, module: string, upstream: "witnessed" | "unknown", observed: string, facts: ReturnType<typeof fact>[], attribution: string }} found
 * @returns {Decision}
 */
const finding = (job, { hop, module, upstream, observed, facts, attribution }) => ({
  status: "finding",
  outcome: "broken",
  window: job.window,
  hop,
  module,
  reason: null,
  upstream,
  observed,
  facts: [fact(job, `the ${job.value.job_kind} job ended ${job.claim} with ${job.value.error_code ?? "no code"} after ${job.value.attempt_count} attempt(s)`), ...facts],
  hypothesis: null,
  falsify: { absence: null, attribution },
});

/**
 * @param {DecideInput} input
 * @returns {Decision}
 */
export function decide({ readings }) {
  const state = readings["recording.job_state"];
  if (state.kind !== "present") return { status: "unknown", reason: "the job's Postgres row was not read" };
  const job = state.observations[0];
  if (job.claim === "succeeded") return { status: "pass" };
  if (job.claim !== "terminal_failure") return { status: "unknown", reason: `the job is ${job.claim}, so it has not failed` };
  const code = job.value.error_code;
  if (job.value.job_kind === "capture" && job.value.claimed === false) return neverClaimed(job);
  if (code === "capture_empty") return empty(job, readings["recording.capture_seen"]);
  const attempts = readings["recording.attempt_failure"];
  return failed(job, attempts.kind === "present" ? attempts.observations : []);
}

/** @param {Readonly<Observation>} job @param {readonly Readonly<Observation>[]} earlier @returns {Decision} */
function failed(job, earlier) {
  const code = job.value.error_code;
  const render = job.value.job_kind === "render";
  return finding(job, {
    hop: render ? "render" : "capture",
    module: render ? "recorder.render" : "recorder.capture",
    upstream: "witnessed",
    observed: `the ${job.value.job_kind} job failed with ${code}${earlier.length > 0 ? `; its failed attempts said ${earlier.map((o) => o.claim).join(", ")}` : ""}`,
    facts: earlier.map((o) => fact(o, `attempt ${o.value.attempt_count} failed with ${o.claim}`)),
    attribution: `a ${job.value.job_kind} attempt that succeeded`,
  });
}

/** @param {Readonly<Observation>} job @returns {Decision} */
function neverClaimed(job) {
  const expired = job.value.error_code === "capture_reservation_expired";
  const stopAfter = job.value.stop_after_ms;
  return finding(job, {
    hop: "claim",
    module: "recorder.claim",
    upstream: "witnessed",
    observed: expired
      ? "no recorder claimed the capture within 10 minutes of its reservation's start, so the reservation expired"
      : `the Episode stopped the Recording ${typeof stopAfter === "number" ? `${Math.round(stopAfter / 1000)} s` : "some time"} after the capture job was created, before any recorder claimed it`,
    facts: [],
    attribution: "an attempt authority row for the job, which every claim writes",
  });
}

/**
 * @param {Readonly<Observation>} job
 * @param {DecideInput["readings"][string]} seen
 * @returns {Decision}
 */
function empty(job, seen) {
  const report = seen.kind === "present" ? seen.observations[0] : null;
  if (report === null || typeof report.value.track_count !== "number") {
    return finding(job, {
      hop: "capture",
      module: "unknown",
      upstream: "unknown",
      observed: report === null ? "the capture committed no media, and the recorder's report of what it saw is not in the log store" : "the capture committed no media, and the recorder did not say what it saw",
      facts: report === null ? [] : [fact(report, `the API failed the capture as empty: ${report.value.media_bundle_count} media bundles`)],
      attribution: "a recording.capture_empty row with track and packet counts",
    });
  }
  const { track_count: tracks, packet_count: packets } = report.value;
  const seenFact = fact(report, `the recorder accepted ${packets} packet(s) on ${tracks} track(s), and committed ${report.value.media_bundle_count} media bundles`);
  if (typeof packets === "number" && packets > 0) {
    return finding(job, {
      hop: "capture_commit",
      module: "recorder.capture",
      upstream: "witnessed",
      observed: `the recorder accepted ${packets} packets on ${tracks} track(s) but committed no media bundle`,
      facts: [seenFact],
      attribution: "a committed media bundle for the capture",
    });
  }
  return finding(job, {
    hop: "capture",
    module: "unknown",
    upstream: "unknown",
    observed: "the recorder accepted no packet; it does not count packets it dropped, such as those after a track rebind, so whether media reached it is unknown",
    facts: [seenFact],
    attribution: "a packet the recorder accepted during the capture",
  });
}
