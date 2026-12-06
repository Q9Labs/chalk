// @ts-check
// fallow-ignore-file complexity -- the rule branches on every kind of evidence; its fixtures and the diagnose-call tests cover each branch, which the CRAP estimate cannot see.
/**
 * recording.not_ready: a post-call recording job that failed, or is still pending long after the Episode ended.
 */

/** @typedef {import("../../scripts/diagnose-call/proof/profile.mjs").Declaration} Declaration */
/** @typedef {import("../../scripts/diagnose-call/proof/profile.mjs").Seat} Seat */
/** @typedef {import("../../scripts/diagnose-call/proof/profile.mjs").DecideInput} DecideInput */
/** @typedef {import("../../scripts/diagnose-call/proof/profile.mjs").Decision} Decision */
/** @typedef {import("../../scripts/diagnose-call/proof/evidence.mjs").Observation} Observation */

/** @param {Readonly<Observation>} o */
const cite = (o) => [o.id];

export const symptom = "recording.not_ready";

/** A recording still not ready this long after the Episode ended is late. */
const RECORDING_READY_MS = 30 * 60_000;

export const expected = `a recording job reaches a terminal state within ${RECORDING_READY_MS / 60_000} min, and the state is succeeded`;

/** @param {Declaration} declaration @param {Seat | null} seat */
export const applies = (declaration, seat) => seat === null && declaration.kind === "job" && declaration.job_kind === "render";

/**
 * @param {DecideInput} input
 * @returns {Decision}
 */
export function decide({ readings, window }) {
  const terminal = readings["recording.job_state"];
  if (terminal.kind === "unknown") return { status: "unknown", reason: "job state not read" };
  if (terminal.kind === "present") {
    const state = terminal.observations[0];
    if (!state) return { status: "unknown", reason: "job state not read" };
    if (state.claim === "terminal_failure" || state.claim === "cancelled") {
      return {
        status: "finding",
        outcome: "broken",
        window: state.window,
        hop: "recorder",
        module: "recorder.job",
        reason: null,
        upstream: "unknown",
        observed: `job ended ${state.claim}`,
        facts: [{ text: `job ended ${state.claim}`, evidence: cite(state), window: state.window, absent: null }],
        hypothesis: null,
        falsify: { absence: null, attribution: "a later succeeded state for the same job" },
      };
    }
    if (state.claim !== "pending") return { status: "pass" };
    if (window.to_ms - window.from_ms <= RECORDING_READY_MS) return { status: "unknown", reason: `pending for less than ${RECORDING_READY_MS / 60_000} min` };
    return {
      status: "finding",
      outcome: "degraded",
      window,
      hop: "recorder",
      module: "recorder.job",
      reason: null,
      upstream: "unknown",
      observed: `job pending ${Math.round((window.to_ms - window.from_ms) / 60_000)} min after the Episode ended`,
      facts: [{ text: "job still pending", evidence: cite(state), window: state.window, absent: null }],
      hypothesis: null,
      falsify: { absence: null, attribution: "a terminal state row for the job inside the window" },
    };
  }
  return { status: "unknown", reason: "job state not read" };
}
