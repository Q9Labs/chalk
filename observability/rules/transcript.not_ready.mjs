// @ts-check
// fallow-ignore-file complexity -- the rule branches on every kind of evidence; its fixtures and recording-cases.test.mjs cover each branch, which the CRAP estimate cannot see.
/**
 * transcript.not_ready: a Recording's transcription job, or the Transcript it prepared, ended without a transcript. The job row says
 * whether the source was prepared; the Transcript and its dispatcher jobs say which provider answer ended it. A job that succeeded
 * with no Transcript is not judged: a silent source makes none.
 */

/** @typedef {import("../../scripts/diagnose-call/proof/profile.mjs").Declaration} Declaration */
/** @typedef {import("../../scripts/diagnose-call/proof/profile.mjs").DecideInput} DecideInput */
/** @typedef {import("../../scripts/diagnose-call/proof/profile.mjs").Decision} Decision */
/** @typedef {import("../../scripts/diagnose-call/proof/evidence.mjs").Observation} Observation */

export const symptom = "transcript.not_ready";

export const expected = "the transcription job prepares the source before it expires, and every chunk the dispatcher sends completes";

/** @param {Declaration} declaration */
export const applies = (declaration) => declaration.kind === "job" && declaration.job_kind === "transcription";

/** What the dispatcher's codes (apps/transcription-dispatcher/src/errors.ts) say about the provider's answer. */
const PROVIDER_ANSWERS = new Map([
  ["provider_rate_limited", "the provider rate-limited the request (HTTP 429)"],
  ["provider_payment_required", "the provider refused for credit or its in-flight budget (HTTP 402)"],
  ["provider_schema_invalid", "the provider's reply failed the dispatcher's schema check"],
  ["provider_rejected", "the provider rejected the request with an HTTP 4xx; a 402 credit refusal was stored under this code until 6 Dec 2026, and the API's transcription.dispatcher_assignment_failed log line for the chunk job carries the status"],
  ["provider_unavailable", "the provider answered HTTP 5xx"],
  ["provider_timeout", "the provider did not answer in time"],
]);

/** @param {Readonly<Observation>} o @param {string} text */
const fact = (o, text) => ({ text, evidence: [o.id], window: o.window, absent: null });

/**
 * @param {Readonly<Observation>} cited
 * @param {{ hop: string, module: string, observed: string, facts: ReturnType<typeof fact>[], attribution: string }} found
 * @returns {Decision}
 */
const finding = (cited, { hop, module, observed, facts, attribution }) => ({
  status: "finding",
  outcome: "broken",
  window: cited.window,
  hop,
  module,
  reason: null,
  upstream: "witnessed",
  observed,
  facts,
  hypothesis: null,
  falsify: { absence: null, attribution },
});

/**
 * @param {DecideInput} input
 * @returns {Decision}
 */
export function decide({ readings }) {
  const state = readings["recording.job_state"];
  if (state.kind !== "present") return { status: "unknown", reason: "the transcription job's Postgres row was not read" };
  const job = state.observations[0];
  if (job.claim === "terminal_failure") return failedJob(job);
  if (job.claim !== "succeeded") return { status: "unknown", reason: `the transcription job is ${job.claim}, so it has not failed` };
  const read = readings["transcript.state"];
  if (read.kind !== "present") return { status: "unknown", reason: "the transcription job succeeded and no Transcript row exists; a silent source makes none, so that alone is not a failure" };
  const transcript = read.observations[0];
  if (transcript.claim === "complete") return { status: "pass" };
  if (transcript.claim !== "terminal_failure") return { status: "unknown", reason: `the Transcript is ${transcript.claim}` };
  const chunks = readings["transcript.chunk_failure"];
  return failedTranscript(job, transcript, chunks.kind === "present" ? chunks.observations : []);
}

/**
 * @param {Readonly<Observation>} job
 * @param {Readonly<Observation>} transcript
 * @param {readonly Readonly<Observation>[]} reported
 * @returns {Decision}
 */
function failedTranscript(job, transcript, reported) {
  const code = String(transcript.value.error_code ?? "no code");
  const answer = PROVIDER_ANSWERS.get(code) ?? null;
  const ended = reported.find((o) => o.value.chunk_state === "dead_letter" && o.claim === code);
  const said = answer === null ? "" : `: ${answer}`;
  return finding(transcript, {
    hop: answer === null ? "transcribe" : "provider",
    module: answer === null ? "dispatcher.transcribe" : "dispatcher.provider",
    observed: `the Transcript failed with ${code}${said}${ended === undefined ? "" : `, on a ${ended.value.artifact_kind} job's attempt ${ended.value.attempt_count}`}`,
    facts: [fact(job, "the transcription job prepared the source"), fact(transcript, `the Transcript ended terminal_failure with ${code}${said}`), ...reported.map((o) => fact(o, `a ${o.value.artifact_kind} job ended ${o.value.chunk_state} with ${o.claim} on attempt ${o.value.attempt_count}`))],
    attribution: "a Transcript job that completed after the failure",
  });
}

/** @param {Readonly<Observation>} job @returns {Decision} */
function failedJob(job) {
  const code = String(job.value.error_code ?? "no code");
  const facts = [fact(job, `the transcription job ended terminal_failure with ${code} after ${job.value.attempt_count} attempt(s)`)];
  if (code === "recording_source_expired") {
    const renewals = Number(job.value.renewal_count ?? 0);
    const when = job.value.attempt_count === 0 ? "before any worker claimed the job" : `during or after attempt ${job.value.attempt_count}`;
    const observed = renewals === 0 ? `the transcription source expired ${when}, and nobody re-armed it` : `the transcription source expired ${when}, after ${renewals} re-arm(s)`;
    return finding(job, {
      hop: "transcription_source",
      module: "api.transcription_source",
      observed,
      facts: [...facts, fact(job, observed)],
      attribution: "a renewal of the job's source after this failure (recording_transcription_source_renewals)",
    });
  }
  return finding(job, {
    hop: "transcription_prepare",
    module: "recorder.transcription",
    observed: `the transcription job failed with ${code}`,
    facts,
    attribution: "a transcription job attempt that succeeded",
  });
}
