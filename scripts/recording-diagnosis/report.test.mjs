import assert from "node:assert/strict";
import test from "node:test";

import { callQuery, episodeIdsOf, pipelineQuery, readWindow, rowsFromTabular, slices, summarize } from "./report.mjs";

const EPISODE = "7ace264e-aa1e-428b-8113-91197e9ecb13";

test("the window must be a real UTC range of at most seven days", () => {
  assert.deepEqual(readWindow({ DIAGNOSIS_SINCE: "2026-12-03T00:00:00Z", DIAGNOSIS_UNTIL: "2026-12-04T00:00:00Z" }), {
    since: Date.parse("2026-12-03T00:00:00Z"),
    until: Date.parse("2026-12-04T00:00:00Z"),
  });
  assert.throws(() => readWindow({ DIAGNOSIS_SINCE: "yesterday", DIAGNOSIS_UNTIL: "2026-12-04T00:00:00Z" }), /UTC timestamps/);
  assert.throws(() => readWindow({ DIAGNOSIS_SINCE: "2026-12-04T00:00:00Z", DIAGNOSIS_UNTIL: "2026-12-03T00:00:00Z" }), /after/);
  assert.throws(() => readWindow({ DIAGNOSIS_SINCE: "2026-11-01T00:00:00Z", DIAGNOSIS_UNTIL: "2026-11-09T00:00:00Z" }), /7 days/);
});

test("a window is read in six-hour slices that cover it exactly", () => {
  const since = Date.parse("2026-12-03T00:00:00Z");
  const parts = slices({ since, until: since + 13 * 60 * 60 * 1000 });
  assert.equal(parts.length, 3);
  assert.equal(parts[0].start, since);
  assert.equal(parts.at(-1).end, since + 13 * 60 * 60 * 1000);
  parts.slice(1).forEach((part, index) => assert.equal(part.start, parts[index].end));
});

test("queries quote the dataset and keep only well-formed Episode ids", () => {
  assert.match(pipelineQuery("chalk-logs"), /^\['chalk-logs'\]/);
  assert.match(pipelineQuery("chalk-logs"), /event startswith 'record' or event startswith 'transcript'/);
  assert.match(pipelineQuery("chalk-logs"), /'sfu\.source_lease_node_failed'/);
  const calls = callQuery("chalk-logs", [EPISODE, "x' or true or '"]);
  assert.match(calls, new RegExp(`in \\('${EPISODE}'\\)`));
  assert.doesNotMatch(calls, /or true/);
  assert.throws(() => callQuery("chalk-logs", ["not-an-id"]), /at least one Episode/);
});

test("tabular rows drop empty fields, and Episodes are collected once each", () => {
  const rows = rowsFromTabular({
    tables: [
      {
        fields: [{ name: "event" }, { name: "attributes.episode_id" }, { name: "attributes.outcome" }],
        columns: [
          ["recording.capture_finished", "recording.capture_finished"],
          [EPISODE, EPISODE.toUpperCase()],
          ["stopped_without_media", null],
        ],
      },
    ],
  });
  assert.deepEqual(rows[1], { event: "recording.capture_finished", "attributes.episode_id": EPISODE.toUpperCase() });
  assert.deepEqual(episodeIdsOf(rows), [EPISODE]);
  assert.throws(() => rowsFromTabular({}), /malformed/);
});

test("the public summary counts events and outcomes without identifiers", () => {
  const summary = summarize([
    { event: "recording.capture_finished", "attributes.outcome": "stopped_without_media", "attributes.episode_id": EPISODE },
    { event: "recording.capture_finished", "attributes.outcome": "stopped_without_media" },
    { event: "recording.job_recovered", "attributes.reason": "capture_stopped_before_completion" },
  ]);
  assert.deepEqual(summary, {
    "recording.capture_finished stopped_without_media": 2,
    "recording.job_recovered capture_stopped_before_completion": 1,
  });
  assert.doesNotMatch(JSON.stringify(summary), new RegExp(EPISODE));
});
