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
  { code: "recording.not_ready", file: "positive.json", finding: { hop: "capture", module: "unknown", fact: /the recorder accepted 0 packet\(s\) on 0 track\(s\)/u } },
  { code: "recording.not_ready", file: "media-lost.json", finding: { hop: "capture_commit", module: "recorder.capture", fact: /the recorder accepted 900 packet\(s\) on 2 track\(s\), and committed 0 media bundles/u } },
  { code: "recording.not_ready", file: "stopped-before-claim.json", finding: { hop: "claim", module: "recorder.claim", fact: /ended terminal_failure with capture_stopped_before_completion after 0 attempt/u } },
  { code: "recording.not_ready", file: "reservation-expired.json", finding: { hop: "claim", module: "recorder.claim", fact: /ended terminal_failure with capture_reservation_expired after 0 attempt/u } },
  { code: "recording.not_ready", file: "render-failed.json", finding: { hop: "render", module: "recorder.render", fact: /attempt 1 failed with render_source_preparation_failed/u } },
  { code: "transcript.not_ready", file: "healthy.json", finding: null },
  { code: "transcript.not_ready", file: "positive.json", finding: { hop: "provider", module: "dispatcher.provider", fact: /transcription_chunk job ended dead_letter with provider_rate_limited on attempt 4/u } },
  { code: "transcript.not_ready", file: "payment-required.json", finding: { hop: "provider", module: "dispatcher.provider", fact: /dead_letter with provider_payment_required/u } },
  { code: "transcript.not_ready", file: "provider-rejected.json", finding: { hop: "provider", module: "dispatcher.provider", fact: /a 402 credit refusal was stored under this code until 6 Dec 2026/u } },
  { code: "transcript.not_ready", file: "source-expired.json", finding: { hop: "transcription_source", module: "api.transcription_source", fact: /expired before any worker claimed the job, and nobody re-armed it/u } },
  { code: "transcript.not_ready", file: "source-expired-leased.json", finding: { hop: "transcription_source", module: "api.transcription_source", fact: /expired during or after attempt 1, and nobody re-armed it/u } },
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
    recording: async () => ({ tenant: fixture.declaration.tenant, items: [{ declaration: fixture.declaration, rows: stored }] }),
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

test("check on a Recording whose job ended days ago still judges it and shows the finding's hop and facts", async () => {
  /** @type {Fixture} */
  const fixture = JSON.parse(readFileSync(new URL("../../../observability/fixtures/recording.not_ready/media-lost.json", import.meta.url), "utf8"));
  const recording = String(fixture.rows[0].recording_id);
  const now = fixture.asof_ms + 3 * 86_400_000;
  const result = await run(["check", "--live", "--tenant", fixture.declaration.tenant, "--recording", recording], { stores: fixtureStores(fixture), now });
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /^check recording=\S+ outcome=broken /u);
  assert.match(result.out, /^f_\w+ broken recording\.not_ready .* hop=capture_commit module=recorder\.capture /mu);
  assert.match(result.out, /^fact: the recorder accepted 900 packet\(s\) on 2 track\(s\), and committed 0 media bundles/mu);
});
