// @ts-check
/**
 * The recording pipeline's fault scenarios, judged through the live reader. Each fixture under observability/fixtures/<code>/ is what
 * apps/api/internal/adapters/postgres/recording_evidence_integration_test.go read back after driving the production pipeline: the
 * Recording's Postgres rows from ReadRecordingEvidence and the rows the obs kernel logged. Here they go through `diagnose job --live
 * --recording` with stores that hand back exactly those rows, so the case runs the same world builder, rules and view as production.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { run } from "../diagnose.mjs";

/** @typedef {{ declaration: import("./profile.mjs").JobDeclaration, rows: Record<string, unknown>[], asof_ms: number }} Fixture */

const CASES = [
  { code: "recording.not_ready", file: "healthy.json", finding: null },
  { code: "recording.not_ready", file: "positive.json", finding: { hop: "media_to_recorder", module: "unknown", fact: /the recorder saw 0 track\(s\) and 0 packet\(s\)/u } },
  { code: "recording.not_ready", file: "media-lost.json", finding: { hop: "capture_commit", module: "recorder.capture", fact: /the recorder saw 2 track\(s\) and 900 packet\(s\), and committed 0 media bundles/u } },
  { code: "recording.not_ready", file: "stopped-before-claim.json", finding: { hop: "claim", module: "recorder.claim", fact: /ended terminal_failure with capture_stopped_before_completion after 0 attempt/u } },
  { code: "recording.not_ready", file: "reservation-expired.json", finding: { hop: "claim", module: "recorder.claim", fact: /ended terminal_failure with capture_reservation_expired after 0 attempt/u } },
  { code: "recording.not_ready", file: "render-failed.json", finding: { hop: "render", module: "recorder.render", fact: /attempt 1 failed with render_source_preparation_failed/u } },
  { code: "transcript.not_ready", file: "healthy.json", finding: null },
  { code: "transcript.not_ready", file: "positive.json", finding: { hop: "provider", module: "dispatcher.provider", fact: /transcription_chunk job ended dead_letter with provider_rate_limited on attempt 4/u } },
  { code: "transcript.not_ready", file: "payment-required.json", finding: { hop: "provider", module: "dispatcher.provider", fact: /dead_letter with provider_payment_required/u } },
  { code: "transcript.not_ready", file: "source-expired.json", finding: { hop: "transcription_source", module: "api.transcription_source", fact: /ended terminal_failure with recording_source_expired/u } },
];

/**
 * Stores that answer a `--recording` read with the fixture's rows: its Postgres rows from `recording-evidence`, the rest from the log.
 * @param {Fixture} fixture
 * @returns {import("../live/stores.mjs").Stores}
 */
function fixtureStores(fixture) {
  const stored = fixture.rows.filter((row) => String(row.name).includes(".db."));
  const logged = fixture.rows.filter((row) => !String(row.name).includes(".db."));
  const unused = () => Promise.reject(new Error("an Episode read in a Recording case"));
  return {
    declaration: unused,
    ledger: unused,
    rows: unused,
    recording: async () => ({ tenant: { id: fixture.declaration.tenant, name: "Fixture" }, items: [{ declaration: fixture.declaration, rows: stored }] }),
    recordingRows: async () => logged,
  };
}

for (const { code, file, finding } of CASES) {
  test(`${code} ${file}: ${finding === null ? "no finding" : `${finding.hop} in ${finding.module}`}`, async () => {
    /** @type {Fixture} */
    const fixture = JSON.parse(readFileSync(new URL(`../../../observability/fixtures/${code}/${file}`, import.meta.url), "utf8"));
    const recording = String(fixture.rows[0].recording_id);
    const result = await run(["job", fixture.declaration.id, "--live", "--tenant", fixture.declaration.tenant, "--recording", recording, "--json"], { stores: fixtureStores(fixture), now: fixture.asof_ms });
    assert.equal(result.code, 0, result.err);
    const view = JSON.parse(result.out);
    const findings = view.records.filter((/** @type {{ t: string, code: string }} */ record) => record.t === "finding" && record.code === code);
    if (finding === null) {
      assert.deepEqual(findings, []);
      assert.equal(view.head.outcome, "healthy", result.out);
      return;
    }
    assert.equal(findings.length, 1, result.out);
    assert.equal(findings[0].hop, finding.hop);
    assert.equal(findings[0].module, finding.module);
    assert.ok(
      findings[0].facts.some((/** @type {{ text: string }} */ fact) => finding.fact.test(fact.text)),
      `no fact matches ${finding.fact}: ${JSON.stringify(findings[0].facts)}`,
    );
  });
}
