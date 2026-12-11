import assert from "node:assert/strict";
import { test } from "node:test";
import { recordingFindings } from "./recordings.mjs";

const T = Date.parse("2026-12-01T10:00:00Z");
const row = (event, attrs, time = T) => ({ event, time, attrs });
const episode = row("db.episode", { ended_at: new Date(T + 600_000).toISOString() });
const stopped = row("db.recording", { recording_id: "r1", status: "failed", failure_code: "capture_stopped_before_completion", jobs: [{ kind: "capture", state: "terminal_failure", attempt_count: 0 }] });
const host = row("db.participant", { participant_id: "p1", joined_at: new Date(T).toISOString() });
const kinds = (rows, covers) => recordingFindings({ episode, rows: [episode, stopped, ...rows] }, T + 86_400_000, covers).map((one) => one.kind);
const all = () => true;
const none = () => false;

test("a capture stopped before claim is nobody_published only with proof that no one published", () => {
  // The logs cover the call and hold no publication: nothing to record.
  assert.deepEqual(kinds([host], all), ["nobody_published"]);
  // Past log retention or after a failed read, a host who joined may have published: the failure stays a failure.
  assert.deepEqual(kinds([host], none), ["recording_failed"]);
  // Postgres alone proves it when no seat ever joined.
  assert.deepEqual(kinds([row("db.participant", { participant_id: "p2", joined_at: null })], none), ["nobody_published"]);
  // A publication the logs hold keeps it a failure.
  assert.deepEqual(kinds([host, row("sfu.publication.started", {})], all), ["recording_failed"]);
});
