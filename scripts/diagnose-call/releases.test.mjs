import assert from "node:assert/strict";
import { test } from "node:test";
import { releaseRows } from "../observability/emit-deploy-marker.mjs";
import { run } from "./diagnose.mjs";
import { diagnoseRows } from "./index.mjs";
import { episodeRows, serverRows, sweepStores, telemetryRow } from "./live/sweep-fixture.mjs";
import { readSpan, sweepQueries } from "./live/sweep-read.mjs";
import { deploysBefore, impactOf, releasesOf } from "./releases.mjs";
import { render } from "./render.mjs";
import { normalizeRow } from "./rows.mjs";
import { readSources } from "./sources.mjs";

const MIN = 60_000;
const T = Date.parse("2026-12-24T10:00:00Z");
const at = (minutes) => new Date(T + minutes * MIN).toISOString();
const TENANT = "11111111-1111-4111-8111-111111111111";
const episodeId = (n) => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;

/** The row the emitter writes for a deploy that ended `minutes` after T, as Axiom returns it. */
function marker(service, minutes, { status = "succeeded", took = 0, commit = "abcdef1234567" } = {}) {
  const now = T + minutes * MIN;
  const [row] = releaseRows({ services: [service], environment: "production", commit, status, started_ms: now - took * MIN, url: "https://ci.example.test/runs/1" }, now);
  return { ...row, _rowId: `release-${service}-${minutes}` };
}
const releases = (...rows) => releasesOf(rows.map((row) => normalizeRow(row)));

/** An Episode of one person who joined and left, whose Recording failed when `broken`. */
function episode(n, start, end, broken) {
  const id = episodeId(n);
  const participant = `33333333-3333-4333-8333-${String(n).padStart(12, "0")}`;
  const seat = { participant, name: `Person ${n}`, identity: `id-${n}`, identity_kind: "user", created_at: at(start), joined_at: at(start), left_at: at(end), left_reason: "left" };
  const recordings = broken ? [{ id: `44444444-4444-4444-8444-${String(n).padStart(12, "0")}`, status: "failed", failure_code: "render_failed" }] : [];
  const said = (type, minutes, fields = {}) => telemetryRow({ episode: id, tenant: TENANT, participant, at: at(minutes), type, ...fields });
  return [
    ...episodeRows({ id, tenant: TENANT, tenant_name: "School", created_at: at(start), ended_at: at(end), end_reason: "ended_by_participant", seats: [seat], recordings }),
    said("join_started", start),
    ...[1, 2, 3, 4, 5].map((minute) => said("call_stats", start + minute, { connection_id: `conn-${n}`, window_ms: 10_000, elapsed_ms: minute * MIN, rtt_ms: 60 })),
    ...serverRows(id, TENANT, at(start)),
  ];
}

test("the emitter's row reads back as a deploy with its start", () => {
  const [release] = releases(marker("api", 0, { took: 5, status: "rolled_back" }));
  assert.deepEqual(release, { id: "release-api-0", service: "api", environment: "production", commit: "abcdef1234567", release: null, status: "rolled_back", url: "https://ci.example.test/runs/1", actor: null, started_ms: T - 5 * MIN, at_ms: T });
});

test("the last deploy of each service in the 24 hours before is found, newest first", () => {
  const known = releases(marker("api", -120), marker("api", -30), marker("sfu", -10), marker("web", -25 * 60), marker("sync", 5));
  assert.deepEqual(
    deploysBefore(known, T).map((release) => release.id),
    ["release-sfu--10", "release-api--30"],
  );
  assert.deepEqual(deploysBefore([], T), []);
});

test("a deploy that was still running when the call failed counts as before it", () => {
  assert.equal(deploysBefore(releases(marker("api", 3, { took: 5 })), T).length, 1);
});

test("a call that went wrong names the deploy before it, and a clean one or one long after does not", () => {
  const report = (rows) =>
    render({
      ...diagnoseRows(
        episodeId(1),
        rows.map((row) => normalizeRow(row)),
        [],
        { now: T + 120 * MIN },
      ),
      elapsedMs: 0,
    });
  const lines = (rows) =>
    report(rows)
      .split("\n")
      .filter((line) => line.includes("Release:"));
  const failed = episode(1, 0, 10, true);
  assert.deepEqual(lines([...failed, marker("api", -12)]), ["  Release: api succeeded in production, started 2026-12-24 09:48:00 UTC, 12 min before the Episode began, commit abcdef12, https://ci.example.test/runs/1 [release-api--12]"]);
  assert.deepEqual(lines([...failed, marker("api", -25 * 60)]), []);
  assert.deepEqual(lines(failed), []);
  assert.deepEqual(lines([...episode(1, 0, 10, false), marker("api", -12)]), []);
});

test("a marker changes nothing else about the diagnosis", () => {
  const rows = episode(1, 0, 10, true).map((row) => normalizeRow(row));
  const judge = (extra) => ({ ...diagnoseRows(episodeId(1), [...rows, ...extra], [], { now: T + 120 * MIN }), releases: null });
  assert.deepEqual(judge([normalizeRow(marker("sfu", -1))]), judge([]));
});

test("diagnose call reads the markers of the day before, and a failed read is a gap that blocks nothing", async () => {
  const asked = [];
  const axiom = (answer) => async (_url, init) => {
    const { apl, startTime } = JSON.parse(init.body);
    if (!apl.includes("release.deployed")) return Response.json({ matches: [] });
    asked.push(startTime);
    return answer();
  };
  const readDb = async () => ({ rows: [{ event: "db.episode", _time: at(0), ended_at: at(30) }], gaps: [] });
  const read = (answer) => readSources({ episodeId: "ep-1", env: { AXIOM_TOKEN: "t", CHALK_LOG_DATASET: "logs" }, fetchImpl: axiom(answer), databaseDays: 14, axiomDays: 30, now: T + 60 * MIN, readDb });
  const { rows } = await read(() => Response.json({ matches: [{ _time: at(-5), _rowId: "r1", data: marker("api", -5) }] }));
  assert.equal(releasesOf(rows).length, 1);
  assert.ok(Date.parse(asked[0]) <= T - 24 * 60 * MIN);
  const { gaps } = await read(() => new Response("", { status: 503 }));
  assert.deepEqual(
    gaps.filter((gap) => gap.what.includes("deploy markers")).map((gap) => gap.blocks),
    [false],
  );
});

const judged = (start, end, outcome) => ({ created_at: at(start), ended_at: end === null ? null : at(end), outcome });

test("the impact compares calls and unmutes before the deploy started with those after it ended", () => {
  const before = [judged(-20, -10, "clean"), judged(-19, -9, "degraded"), judged(-18, -8, "clean"), judged(-17, -7, "clean")];
  const across = [judged(-10, 2, "broken"), judged(2, 20, "broken")];
  const after = [judged(6, 20, "broken"), judged(7, null, "clean"), judged(8, 9, "unknown")];
  const outside = [judged(-40, -35, "broken"), judged(36, 40, "broken")];
  const unmute = (minutes, ms) => ({ at_ms: T + minutes * MIN, ms });
  const impact = impactOf({ started_ms: T, at_ms: T + 5 * MIN, window_ms: 30 * MIN, now: T + 600 * MIN, episodes: [...before, ...across, ...after, ...outside], unmutes: [unmute(-10, 100), unmute(2, 9000), unmute(10, 250)] });
  assert.deepEqual([impact.before.episodes, impact.before.fault_rate, impact.before.unmute_p95_ms], [4, 0.25, 100]);
  assert.deepEqual([impact.after.episodes, impact.after.unknown, impact.after.fault_rate, impact.after.unmute_p95_ms], [3, 1, 0.5, 250]);
  assert.deepEqual([impact.across.episodes, impact.across.broken], [2, 2]);
  assert.deepEqual(impact.delta, { fault_rate: 0.25, unmute_p95_ms: 150 });
});

test("an empty side has no rate and no delta, never a zero", () => {
  const impact = impactOf({ started_ms: T, at_ms: T, window_ms: 30 * MIN, now: T + 60 * MIN, episodes: [judged(1, 5, "clean")], unmutes: [] });
  assert.deepEqual([impact.before.episodes, impact.before.fault_rate, impact.after.fault_rate], [0, null, 0]);
  assert.deepEqual(impact.delta, { fault_rate: null, unmute_p95_ms: null });
});

test("a window that is not over yet shortens both sides", () => {
  const impact = impactOf({ started_ms: T, at_ms: T, window_ms: 30 * MIN, now: T + 10 * MIN, episodes: [judged(-20, -15, "broken"), judged(-5, -1, "clean")], unmutes: [] });
  assert.deepEqual([impact.window_ms, impact.before.episodes, impact.before.fault_rate], [10 * MIN, 1, 0]);
});

const stores = (markers, rows) => ({ ...sweepStores(rows), releases: async (window) => markers.filter((row) => Date.parse(row._time) >= window.from_ms && Date.parse(row._time) <= window.to_ms) });

test("diagnose release judges both sides of the last deploy of a service", async () => {
  const rows = [...episode(1, -20, -10, false), ...episode(2, 5, 15, true)];
  const all = stores([marker("api", 0), marker("web", 3)], rows);
  const text = await run(["release", "--service", "api"], { stores: all, now: T + 120 * MIN });
  assert.equal(text.code, 0);
  assert.match(text.out, /^release service=api status=succeeded env=production/u);
  assert.match(text.out, /^before \S+ episodes=1 broken=0/mu);
  assert.match(text.out, /^after \S+ episodes=1 broken=1/mu);
  assert.match(text.out, /^delta fault_rate=\+100pp unmute_p95=unknown$/mu);
  assert.match(text.out, /^nearby service=web/mu);
  const json = JSON.parse((await run(["release", "--at", at(0), "--window", "1h", "--json"], { stores: all, now: T + 120 * MIN })).out);
  assert.deepEqual([json.release, json.impact.window_ms, json.impact.after.broken], [null, 60 * MIN, 1]);
});

test("diagnose release says when no deploy left a marker, and refuses a wrong command line", async () => {
  const none = await run(["release"], { stores: stores([], []), now: T });
  assert.deepEqual([none.code, none.out.startsWith("none: ")], [0, true]);
  for (const argv of [["--window", "2d"], ["--window", "0m"], ["--at", "yesterday"], ["--at", at(60)], ["--bogus"], ["--service"]]) assert.equal((await run(["release", ...argv], { stores: stores([], []), now: T })).code, 64, argv.join(" "));
});

/** A client report from the one person in the call `episode(n, ...)` makes, `minute` after T. */
const reported = (n, minute, type, fields) => telemetryRow({ episode: episodeId(n), tenant: TENANT, participant: `33333333-3333-4333-8333-${String(n).padStart(12, "0")}`, at: at(minute), type, ...fields });

/** A sound that stayed blocked for 20 s. It is a fault only for a person who took part before it. */
const blocked = (n, minute) => reported(n, minute, "audio_receive_stuck", { source: "microphone", receive_state: "announced", play_result: "NotAllowedError", duration_ms: 20_000 });

/** `diagnose release --at T` over 30 minutes, as JSON, with the sweep windows it asked for. */
async function around(rows, now) {
  const asked = [];
  const { out } = await run(["release", "--at", at(0), "--json"], { stores: { ...sweepStores(rows, asked), releases: async () => [] }, now: T + now * MIN });
  return { impact: JSON.parse(out).impact, asked };
}

test("a call is judged to its own end, so a fault after the window still counts against the deploy", async () => {
  const calls = [...episode(1, -20, -10, false), ...episode(2, 5, 90, false), reported(2, 8, "chat_send", { outcome: "succeeded" })];
  const clean = (await around(calls, 300)).impact;
  const late = (await around([...calls, blocked(2, 75)], 300)).impact;
  const uploaded = (await around([...calls, blocked(2, 91)], 300)).impact;
  assert.deepEqual([clean.after.episodes, clean.after.broken + clean.after.degraded], [1, 0]);
  for (const impact of [late, uploaded]) assert.deepEqual([impact.after.episodes, impact.after.broken + impact.after.degraded], [1, 1]);
  assert.deepEqual([late.after.to_ms, late.before], [T + 30 * MIN, clean.before]);
});

test("reading past the window admits no call that began after it", async () => {
  const { impact, asked } = await around([...episode(1, 5, 90, false), ...episode(2, 31, 60, true)], 300);
  assert.deepEqual([impact.after.episodes, impact.after.broken, impact.across.episodes], [1, 0, 0]);
  assert.equal(asked[0].to_ms, T + 30 * MIN);
});

test("the read follows its calls to their end and the arrival grace, and never past now", () => {
  const window = { from_ms: T - 30 * MIN, to_ms: T + 30 * MIN, tenant: null, exclude: [] };
  const call = (ended_at) => ({ event: "db.episode", episode_id: episodeId(1), _time: at(5), ended_at });
  const end = (ended_at, now) => (readSpan({ ...window, follow_until_ms: T + now * MIN }, [call(ended_at)]).to_ms - T) / MIN;
  assert.equal(end(at(90), 300), 92);
  assert.equal(end(at(90), 91), 91);
  assert.equal(end(null, 40), 40);
  assert.equal(end(at(10), 300), 30, "a call that ended inside the window leaves its end as it is");
  assert.equal(readSpan(window, [call(null)]).to_ms, window.to_ms, "a sweep still stops at its window's end");
});

test("a read that follows its calls asks Axiom for those calls alone", () => {
  const window = { from_ms: T, to_ms: T + MIN, tenant: null, exclude: [], follow_until_ms: T + 60 * MIN };
  const call = (n) => ({ event: "db.episode", episode_id: episodeId(n) });
  const queries = sweepQueries(window, [call(1), call(2)]);
  assert.equal(queries.length, 2);
  assert.ok(queries.every((apl) => apl.includes(`['attributes.episode_id'] in ('${episodeId(1)}', '${episodeId(2)}')`)));
  assert.deepEqual(sweepQueries(window, []), []);
});
