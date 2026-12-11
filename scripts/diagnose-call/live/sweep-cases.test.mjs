// @ts-check
// `diagnose sweep` cases that fold or widen what the sweep reads: bursts, a Leave followed by someone else's seat, a call that reported
// after it ended, and the offline file reader. Every id, name and row here is made up.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { run } from "../diagnose.mjs";
import { NOW, TENANT, at, episode, episodeRows, id, seat, sent, stats, sweepStores } from "./sweep-fixture.mjs";
import { realStores } from "./stores.mjs";

test("a run of one-seat Episodes of one Tenant folds into a burst line, and --strict ignores it", async () => {
  const visitor = (/** @type {number} */ n) => episodeRows({ id: id(`b${n}`), tenant: id("99"), tenant_name: "Public Spaces", created_at: at(40 - n * 2), ended_at: at(30 - n * 2), seats: [seat(id(`v${n}`), `visitor${n}`, { joined_at: null })] });
  const rows = [1, 2, 3, 4, 5].flatMap(visitor);
  const { out, code } = await run(["sweep", "--live", "--strict"], { stores: sweepStores(rows), now: NOW });
  assert.match(out.split("\n")[0], / synthetic=0 burst=5 /u);
  assert.match(out, new RegExp(`^burst tenant="Public Spaces" episodes=5 .* codes=\\S+ from=\\S+ to=\\S+ next: diagnose sweep --live --tenant ${id("99")}$`, "mu"));
  assert.doesNotMatch(out, new RegExp(`^episode ${id("b1")}`, "mu"));
  assert.equal(code, 0);
  const four = await run(["sweep", "--live"], { stores: sweepStores([1, 2, 3, 4].flatMap(visitor)), now: NOW });
  assert.match(four.out, new RegExp(`^episode ${id("b1")} `, "mu"));
});

test("a seat opened seconds after someone else's Leave is no ghost: the person who never arrived is still flagged", async () => {
  const left = new Date(NOW - 10 * 60_000).toISOString();
  const opened = new Date(NOW - 10 * 60_000 + 3_000).toISOString();
  const alice = seat(id("d1"), "Alice", { identity: id("f1"), joined_at: at(20), left_at: left, left_reason: "left" });
  const bob = seat(id("d2"), "Bob", { identity: id("f2"), created_at: opened, joined_at: null, left_at: at(8), left_reason: "left" });
  const rows = [...episode(id("e7"), [alice, bob]), ...stats(id("e7"), id("d1"), { rtt_ms: 60 })];
  const { out, code } = await run(["sweep", "--live", "--strict"], { stores: sweepStores(rows), now: NOW });
  assert.match(out, /^ {2}degraded never_arrived "Bob" /mu, out);
  assert.doesNotMatch(out, /ghost_seat/u);
  assert.equal(code, 3);
});

test("a call that ended before the window but reported inside it is judged too", async () => {
  const late = id("e6");
  const rows = [
    ...episodeRows({ id: late, tenant: TENANT, tenant_name: "Customer", created_at: at(60), ended_at: at(35), end_reason: "linger_expired", seats: [seat(id("d3"), "Late", { created_at: at(60), joined_at: at(60), left_at: at(35) })] }),
    sent(late, id("d3"), 20, "audio_receive_stuck", { source: "microphone", receive_state: "announced", play_result: "NotAllowedError", duration_ms: 20_000 }),
  ];
  const { out, code } = await run(["sweep", "--live", "--strict", "--since", "30m"], { stores: sweepStores(rows), now: NOW });
  assert.match(out, new RegExp(`^episode ${late} outcome=broken `, "mu"), out);
  assert.match(out, /^ {2}broken autoplay_blocked "Late" /mu);
  assert.equal(code, 3);
});

test("the offline sweep unpacks a relayed report's evidence body the way the live reader does", async () => {
  const relayed = id("e5");
  const report = sent(relayed, id("d4"), 20, "audio_receive_stuck", { source: "microphone", receive_state: "announced", play_result: "NotAllowedError", duration_ms: 20_000 });
  // The API relay indexes a few fields and packs the whole record into the body (apps/api/internal/observability/axiom_evidence.go).
  const { attributes, ...rest } = report;
  const packed = { ...rest, "attributes.event": attributes.event, "attributes.episode_id": relayed, "attributes.tenant_id": TENANT, body: `chalk-evidence-v2:${JSON.stringify(attributes)}` };
  const rows = [...episode(relayed, [seat(id("d4"), "Relayed")]), ...stats(relayed, id("d4"), { rtt_ms: 60 }), packed];
  const dir = mkdtempSync(join(tmpdir(), "sweep-file-"));
  try {
    const file = join(dir, "rows.ndjson");
    writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n"));
    const { out } = await run(["sweep", "--live"], { stores: realStores({ CHALK_LOG_FILE: file }), now: NOW });
    assert.match(out, /^ {2}broken autoplay_blocked "Relayed" /mu, out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
