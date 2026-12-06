// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import * as notReady from "../../observability/rules/recording.not_ready.mjs";
import * as stuck from "../../observability/rules/recording.stuck.mjs";
import * as renderFailed from "../../observability/rules/render.failed.mjs";
import * as urlExpired from "../../observability/rules/playback.url_expired.mjs";

const observation = (fact, source, claim, value, window = { from_ms: 0, to_ms: 1000 }) => ({ fact, source, origin: null, subject: { job: "77777777-7777-4777-8777-777777777777" }, window, claim, value, evidence: [] });
const input = (observations, window = { from_ms: 0, to_ms: 1000 }) => ({
  window,
  readings: Object.fromEntries(observations.map((o) => [o.fact, { kind: "present", observations: [o] }])),
});

test("a one-second-old pending export is not ended or failed", () => {
  const decision = notReady.decide(input([observation("recording.job_state", "db", "pending", { recording_job_state: "pending", recording_job_kind: "render", job_id: "77777777-7777-4777-8777-777777777777" })]));
  assert.notEqual(decision.status, "finding");
});

test("a completed capture resting in capture_complete is not stuck", () => {
  const decision = stuck.decide(
    input(
      [
        observation("recording.job_state", "db", "succeeded", { recording_job_state: "succeeded", recording_job_kind: "capture", job_id: "77777777-7777-4777-8777-777777777777" }),
        observation("recording.pipeline", "db", "capture_complete", { recording_pipeline_state: "capture_complete", recording_updated_ms: 0 }, { from_ms: 0, to_ms: 120000 }),
        observation("recording.episode", "db", "ended", { recording_episode_ended_ms: 60000 }, { from_ms: 0, to_ms: 120000 }),
      ],
      { from_ms: 0, to_ms: 120000 },
    ),
  );
  assert.equal(decision.status, "pass");
});

test("a download failure with readable bundles is not called source expiry", () => {
  const decision = renderFailed.decide(
    input([
      observation("recording.job_state", "db", "terminal_failure", { recording_job_kind: "render", job_id: "77777777-7777-4777-8777-777777777777", recording_error_code: "render_input_download_failed", recording_terminal_ms: 1000 }),
      observation("recording.bundle_head", "r2", "ok", { recording_head_result: "ok" }),
    ]),
  );
  assert.equal(decision.status, "finding");
  assert.notEqual(decision.reason, "render.source_expired");
  assert.equal(decision.outcome, "broken");
});

test("a browser decode error is not called URL expiry from age alone", () => {
  const decision = urlExpired.decide(input([observation("playback.url", "api", "true", { playback_signed_ms: 0, playback_expires_ms: 600000 }), observation("playback.error", "web", "3", { media_error_code: 3, url_age_ms: 660000, url_lifetime_ms: 600000, mint_count: 1 })]));
  assert.equal(decision.status, "pass");
});
