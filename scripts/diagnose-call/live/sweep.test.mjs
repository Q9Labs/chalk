// @ts-check
// `diagnose sweep`: every Episode open in a window, flagged ones first, with who had which problem on which device. Every id, name
// and row here is made up.
import assert from "node:assert/strict";
import test from "node:test";
import { run } from "../diagnose.mjs";
import { participantHash } from "../rows.mjs";
import { realStores } from "./stores.mjs";
import { alertRowSteps, reportsApl, telemetryApl, timeMs } from "./sweep-read.mjs";
import { roleOf } from "./sweep.mjs";

/** @typedef {import("./sweep-read.mjs").SweepRead} SweepRead */
/** @typedef {import("./sweep-read.mjs").SweepSeat} SweepSeat */

const TENANT = "5e000000-0000-4000-8000-000000000001";
const id = (/** @type {string} */ tail) => `5e000000-0000-4000-8000-${tail.padStart(12, "0")}`;
const NOW = Date.parse("2026-12-07T15:00:00Z");
const at = (/** @type {number} */ minutes) => new Date(NOW - minutes * 60_000).toISOString();

/** @param {string} participant @param {string} name @param {Partial<SweepSeat>} [extra] @returns {SweepSeat} */
const seat = (participant, name, extra = {}) => ({ participant, name, role: "collaborator", metadata: null, identity: null, account: null, created_at: at(28), joined_at: at(28), left_at: at(5), left_reason: "left", ...extra });
/** @param {string} episode @param {SweepSeat[]} seats @param {import("./sweep-read.mjs").SweepRecording[]} [recordings] */
const episode = (episode, seats, recordings = []) => ({ id: episode, tenant: TENANT, tenant_name: "Synthetic", space: id("5"), created_at: at(29), ended_at: at(4), end_reason: "linger_expired", seats, recordings });

const TEACHER = id("a1");
const ADMIN = id("a2");
const STUDENT = id("a3");
const STUCK = id("e1");
const RECORDED = id("e2");
const HEALTHY = id("e3");

/** @type {SweepRead} */
const READ = {
  episodes: [
    episode(STUCK, [seat(TEACHER, "Teacher", { metadata: { principal: "teacher:t1" } }), seat(ADMIN, "Admin", { role: "owner", metadata: { role: "admin" } })]),
    episode(RECORDED, [seat(STUDENT, "Student")], [{ id: id("r1"), status: "failed", failure_code: "render_resolve_input_failed", jobs: [{ kind: "render", state: "terminal_failure", error_code: "render_resolve_input_failed" }] }]),
    episode(HEALTHY, [seat(id("a4"), "Quiet")]),
  ],
  reports: [
    { _time: at(20), episode_id: STUCK, participant: participantHash(ADMIN), failure: "audio_receive_stuck", source: "microphone", receive_state: "announced", play_result: "NotAllowedError" },
    { _time: at(19), episode_id: STUCK, participant: participantHash(ADMIN), failure: "audio_receive_stuck", source: "microphone", receive_state: "announced", play_result: "NotAllowedError" },
  ],
  telemetry: [{ episode_id: STUCK, participant: participantHash(ADMIN), rows: 40, os: ["windows"], family: ["chrome"], country: ["PK"], rtt_p50: 92.4, rtt_max: 310, stats: 30, tcp: 4, recoveries: 0 }],
};

/** @param {SweepRead} read */
const stores = (read) => /** @type {import("./stores.mjs").Stores} */ (/** @type {unknown} */ ({ sweep: async () => read }));

test("the sweep lists the Episodes with a finding, with their ids and next: lines, and one clean line for the healthy one", async () => {
  const result = await run(["sweep", "--live", "--tenant", TENANT, "--since", "30m"], { stores: stores(READ), now: NOW });
  assert.equal(result.code, 0, result.err);
  const lines = result.out.split("\n");
  assert.match(lines[0], /^sweep window=2026-12-07T14:30Z\.\.2026-12-07T15:00Z tenant=5e000000\S+ episodes=3 broken=2 degraded=0 clean=1 /u);
  assert.match(result.out, new RegExp(`^episode ${STUCK} outcome=broken `, "mu"));
  assert.match(result.out, /^ {2}broken autoplay_blocked "Admin" 14:40Z\.\.14:41Z the browser blocked playback until the viewer clicks the page; x2 source=microphone receive_state=announced play_result=NotAllowedError \(reported, not ledger-checked\)$/mu);
  assert.match(result.out, /^ {2}degraded tcp_fallback "Admin" 4 of 30 stats samples over TCP/mu);
  assert.match(result.out, /^ {2}person Admin role=admin\/owner seats=1 device=windows browser=chrome country=PK rtt=92ms max=310ms tcp=4$/mu);
  assert.match(result.out, new RegExp(`^  next: diagnose --live --tenant ${TENANT} --episode ${STUCK}$`, "mu"));
  assert.match(result.out, new RegExp(`^episode ${RECORDED} outcome=broken `, "mu"));
  assert.match(result.out, /^ {2}broken recording_failed recording \S+ render_resolve_input_failed; jobs render=terminal_failure\(render_resolve_input_failed\)$/mu);
  assert.match(result.out, new RegExp(`^  next: diagnose check --live --tenant ${TENANT} --recording ${id("r1")}$`, "mu"));
  const healthy = lines.filter((line) => line.includes(HEALTHY));
  assert.deepEqual(healthy.length, 1, "a clean Episode is one line with no next:");
  assert.match(healthy[0], /outcome=clean/u);
  assert.ok(lines.indexOf(healthy[0]) > lines.findIndex((line) => line.includes(RECORDED)), "flagged Episodes come first");
});

test("a seat the same person got seconds after leaving that never joined is a ghost seat; each seat of a rejoin gets its story; neither breaks the call", async () => {
  const back = { ...seat(id("b2"), "Teacher", { metadata: { principal: "teacher:t1" } }), created_at: at(5), joined_at: at(4.5), left_at: at(4) };
  const ghost = { ...seat(id("b3"), "Teacher", { metadata: { principal: "teacher:t1" } }), created_at: new Date(Date.parse(at(4)) + 2_000).toISOString(), joined_at: null, left_at: at(2), left_reason: null };
  const read = { episodes: [episode(HEALTHY, [seat(TEACHER, "Teacher", { metadata: { principal: "teacher:t1" } }), back, ghost])], reports: [], telemetry: [] };
  const result = await run(["sweep", "--live", "--json"], { stores: stores(read), now: NOW });
  const [judged] = JSON.parse(result.out).episodes;
  assert.equal(judged.outcome, "clean");
  assert.deepEqual(judged.findings.map((/** @type {{ code: string }} */ finding) => finding.code).toSorted(), ["ghost_seat", "seat", "seat", "seat"]);
  assert.equal(judged.people.length, 1, "three seats of one person are one person");
  assert.equal(judged.people[0].role, "teacher/collaborator");
});

test("an empty window prints none and exits 0; --strict exits 3 only when something is flagged", async () => {
  const empty = await run(["sweep", "--live", "--strict"], { stores: stores({ episodes: [], reports: [], telemetry: [] }), now: NOW });
  assert.equal(empty.code, 0);
  assert.match(empty.out, /^none: no Episode was open in the window$/mu);
  assert.equal((await run(["sweep", "--live", "--strict"], { stores: stores(READ), now: NOW })).code, 3);
});

test("usage mistakes exit 64 before any store is read", async () => {
  const untouchable = /** @type {import("./stores.mjs").Stores} */ (new Proxy({}, { get: () => assert.fail("a usage mistake read a store") }));
  for (const argv of [["sweep"], ["sweep", "--live", "--since", "30s"], ["sweep", "--live", "--tenant", "TH"], ["sweep", "--live", "--from", "2026-12-07T13:00Z"], ["sweep", "--live", "--episode", HEALTHY]]) {
    assert.equal((await run(argv, { stores: untouchable, now: NOW })).code, 64, argv.join(" "));
  }
});

test("the sweep classifies client reports with the connection-report alert's own query text", () => {
  const steps = alertRowSteps();
  assert.match(steps, /^where \['service\.name'\] == 'chalk-api'/u);
  assert.match(steps, /extend failure=case\(/u);
  assert.doesNotMatch(steps, /summarize/u, "the sweep stops before the alert groups rows");
  assert.match(reportsApl(TENANT), new RegExp(`\\['attributes.tenant_id'\\] == '${TENANT}'`, "u"));
  assert.throws(() => alertRowSteps("['${LOG_DATASET}']\n| where true"), /changed shape/u);
});

test("a log file cannot answer the sweep, and says so instead of reading nothing", async () => {
  const result = await run(["sweep", "--live"], { stores: realStores({ CHALK_LOG_FILE: "/dev/null" }), now: NOW });
  assert.equal(result.code, 69);
  assert.match(result.err, /CHALK_LOG_FILE cannot answer it/u);
});

test("a role comes from the seat's metadata when the Tenant set one", () => {
  assert.equal(roleOf(seat(TEACHER, "T", { role: "owner", metadata: { role: "admin" } })), "admin/owner");
  assert.equal(roleOf(seat(TEACHER, "T", { metadata: { key: "student:abc" } })), "student/collaborator");
  assert.equal(roleOf(seat(TEACHER, "T", { metadata: { note: "free text here" } })), "collaborator");
});

test("a deleted Recording is not overdue, two people who share metadata stay two, and a person's round trip is their latest seat's", async () => {
  const shared = { metadata: { role: "student" } };
  const first = seat(id("c1"), "Alice", { ...shared, left_at: at(20) });
  const back = seat(id("c2"), "Alice", { ...shared, created_at: at(19), joined_at: at(19), left_at: at(5) });
  const read = {
    episodes: [episode(HEALTHY, [first, back, seat(id("c3"), "Bob", shared)], [{ id: id("r2"), status: "deleted", failure_code: null, jobs: [] }])],
    reports: [],
    telemetry: [
      { episode_id: HEALTHY, participant: participantHash(id("c2")), rows: 5, os: [], family: [], country: [], rtt_p50: 50, rtt_max: 60, last: at(5), stats: 5, tcp: 0, recoveries: 0 },
      { episode_id: HEALTHY, participant: participantHash(id("c1")), rows: 5, os: [], family: [], country: [], rtt_p50: 900, rtt_max: 950, last: at(20), stats: 5, tcp: 0, recoveries: 0 },
    ],
  };
  const [judged] = JSON.parse((await run(["sweep", "--live", "--json"], { stores: stores(read), now: NOW })).out).episodes;
  assert.ok(!judged.findings.some((/** @type {{ code: string }} */ finding) => finding.code.startsWith("recording_")), "a deleted Recording is done");
  assert.deepEqual(
    judged.people.map((/** @type {{ name: string, rtt_p50_ms: number | null }} */ person) => [person.name, person.rtt_p50_ms]),
    [
      ["Alice", 50],
      ["Bob", null],
    ],
  );
});

test("an on-demand Tenant's capture waiting for a render is not overdue; an automatic one still pending is", async () => {
  const waiting = { id: id("r3"), status: "pending", failure_code: null, render_mode: "on_demand", pipeline_state: "capture_complete", jobs: [{ kind: "capture", state: "succeeded", error_code: null }] };
  const stalled = { ...waiting, id: id("r4"), render_mode: "automatic", pipeline_state: "render_queued" };
  const ended = { ...episode(HEALTHY, [seat(id("d1"), "Quiet")], [waiting, stalled]), ended_at: at(180) };
  const [judged] = JSON.parse((await run(["sweep", "--live", "--json"], { stores: stores({ episodes: [ended], reports: [], telemetry: [] }), now: NOW })).out).episodes;
  assert.deepEqual(
    judged.findings.map((/** @type {{ code: string, who: string }} */ finding) => `${finding.code} ${finding.who}`),
    [`recording_not_completed recording ${id("r4")}`],
  );
});

test("a --tenant uuid in capitals reads as the lowercase id the stores hold", async () => {
  /** @type {import("./sweep-read.mjs").SweepWindow[]} */
  const asked = [];
  const spy = /** @type {import("./stores.mjs").Stores} */ (
    /** @type {unknown} */ ({
      sweep: async (/** @type {any} */ window) =>
        (asked.push(window), { episodes: [], reports: [], telemetry: [] }),
    })
  );
  await run(["sweep", "--live", "--tenant", TENANT.toUpperCase()], { stores: spy, now: NOW });
  assert.equal(asked[0].tenant, TENANT);
});

test("a partial Axiom answer is a store error, never a short read", async () => {
  const partial = async () => new Response(JSON.stringify({ status: { isPartial: true }, matches: [], tables: [{ fields: [], columns: [] }] }), { status: 200 });
  const live = realStores({ AXIOM_TOKEN: "t", CHALK_LOG_DATASET: "d" }, /** @type {typeof fetch} */ (partial));
  await assert.rejects(live.rows(HEALTHY, { from_ms: NOW - 60_000, to_ms: NOW }), /Axiom returned a partial result/u);
});

test("a seat's own telemetry flags unclean socket closes and a slow round trip, and notes refused uploads", async () => {
  const row = { episode_id: STUCK, participant: participantHash(TEACHER), rows: 9, os: [], family: [], country: [], rtt_p50: 420, rtt_max: 900, stats: 5, tcp: 0, recoveries: 2, abnormal_closes: ["1006", "1006", "1008"], rejected: ["participant_gone"] };
  const result = await run(["sweep", "--live"], { stores: stores({ ...READ, reports: [], telemetry: [row] }), now: NOW });
  assert.match(result.out, /^ {2}degraded reconnect "Teacher" 2 reconnect attempts/mu);
  assert.match(result.out, /^ {2}degraded sync_socket_closed "Teacher" close codes 1006x2 1008x1/mu);
  assert.match(result.out, /^ {2}degraded high_rtt "Teacher" median round trip 420 ms, above the healthy 300 ms/mu);
  assert.match(result.out, /^ {2}note telemetry_refused "Teacher" the API refused its uploads: participant_gonex1$/mu);
});

test("a close or refusal count past the 20 Axiom lists says how many it saw in all", async () => {
  const row = { episode_id: STUCK, participant: participantHash(TEACHER), rows: 40, os: [], family: [], country: [], rtt_p50: null, rtt_max: null, stats: 0, tcp: 0, recoveries: 0, abnormal_closes: Array(20).fill("1006"), abnormal_close_count: 27, rejected: ["participant_gone"], rejected_count: 1 };
  const result = await run(["sweep", "--live"], { stores: stores({ ...READ, reports: [], telemetry: [row] }), now: NOW });
  assert.match(result.out, /close codes 1006x20 \(20 of 27 listed\)/u);
  assert.match(result.out, /participant_gonex1$/mu);
});

test("TCP samples include a TURN relay reached over TCP or TLS, and gap markers and refused rows are not samples", () => {
  const apl = telemetryApl(null);
  assert.match(apl, /tcp=countif\(accepted and type == 'call_stats' and isempty\(gap\) and \(connection == 'tcp' or relay in \('tcp', 'tls'\)\)\)/u);
  assert.match(apl, /stats=countif\(accepted and type == 'call_stats' and isempty\(gap\)\)/u);
  assert.match(apl, /attempt=accepted and type == 'recovery_attempt' and outcome != 'failed', failed=accepted and /u, "a refused row is no reconnect attempt");
});

test("a dial counted offline is one socket attempt, not one row per report of it", () => {
  assert.match(telemetryApl(null), /offline_dials=dcountif\(dial_key, joining and dial and online == 'false'\)/u, "a timed-out dial reports sync_dial_timeout and sync_connect_failed for one attempt");
});

test("a seat's join counts take only what its client sent while joining, the alert's test for a join failure", () => {
  const apl = telemetryApl(null);
  assert.match(apl, /joining=accepted and state == 'joining'/u);
  for (const count of ["connect_failed=countif(joining and", "dial_timeouts=countif(joining and", "join_closes=make_list_if(close_code, joining and", "failed_at=minif(_time, joining and", "failed_codes=make_set_if(code, joining and"]) {
    assert.ok(apl.includes(count), `${count}: a call that dropped after it went live is not a failed join`);
  }
});

test("two public-link guests who share a name stay two people; a guest the Tenant keyed rejoining stays one", async () => {
  const keyed = { metadata: { principal: "student:s1" } };
  const read = { episodes: [episode(HEALTHY, [seat(id("c1"), "Guest"), seat(id("c2"), "Guest"), seat(id("c3"), "Student", keyed), seat(id("c4"), "Student", keyed)])], reports: [], telemetry: [] };
  const [judged] = JSON.parse((await run(["sweep", "--live", "--json"], { stores: stores(read), now: NOW })).out).episodes;
  assert.deepEqual(
    judged.people.map((/** @type {{ name: string, seats: number }} */ person) => `${person.name}x${person.seats}`),
    ["Guestx1", "Guestx1", "Studentx2"],
  );
});

test("a failed reconnect is one attempt, and a failure whose start is before the window still counts", () => {
  const apl = telemetryApl(null);
  assert.match(apl, /starts=countif\(attempt\)/u, "every start is one attempt");
  assert.doesNotMatch(apl, /sync_digest_fail/u, "a Sync digest refusal during the cooldown starts no attempt, so it never adds one");
  for (const mechanism of ["ice_restart"]) {
    assert.ok(apl.includes(`iff(isnotnull(${mechanism}_fail) and (isnull(${mechanism}_start) or ${mechanism}_fail < ${mechanism}_start), 1, 0)`), `${mechanism}: only a failure before every start adds an attempt`);
  }
  assert.match(apl, /by tenant=tostring\(\['attributes\.tenant_id'\]\), episode_id, participant/u);
});

test("reconnect telemetry that arrives after its Episode ended keeps the Episode in the sweep, opened with the row's Tenant", async () => {
  const late = id("e7");
  const row = { tenant: TENANT, episode_id: late, participant: "p", rows: 3, os: [], family: [], country: [], rtt_p50: null, rtt_max: null, stats: 0, tcp: 0, recoveries: 1 };
  const result = await run(["sweep", "--live", "--strict"], { stores: stores({ episodes: [], reports: [], telemetry: [row] }), now: NOW });
  assert.equal(result.code, 3, result.out);
  assert.match(result.out, /^ {2}degraded reconnect seat p {1,2}1 reconnect attempts/mu);
  assert.match(result.out, new RegExp(`^  next: diagnose --live --tenant ${TENANT} --episode ${late}$`, "mu"));
});

test("a late report for an Episode outside the window opens it with the report's own Tenant, and an unknown Tenant prints no live command", async () => {
  const late = id("e9");
  const lost = id("e8");
  const report = (/** @type {string} */ episode_id, /** @type {string} */ tenant) => ({ _time: at(3), tenant, episode_id, participant: "p", failure: "join_failed" });
  const read = { episodes: [], reports: [report(late, TENANT), report(lost, "")], telemetry: [] };
  const out = (await run(["sweep", "--live"], { stores: stores(read), now: NOW })).out;
  assert.match(out, new RegExp(`^  next: diagnose --live --tenant ${TENANT} --episode ${late}$`, "mu"));
  assert.doesNotMatch(out, new RegExp(`--episode ${lost}`, "u"));
  assert.match(out, new RegExp(`^  next: diagnose call ${lost}$`, "mu"));
});

test("a name with a newline, an ANSI escape or a C1 code prints escaped, so it can't fake a line", async () => {
  const read = { episodes: [episode(STUCK, [seat(ADMIN, "Eve\n  broken fake_finding \u001b[2J\u009b")])], reports: [READ.reports[0]], telemetry: [] };
  const out = (await run(["sweep", "--live", "--tenant", TENANT], { stores: stores(read), now: NOW })).out;
  assert.doesNotMatch(out, /^ {2}broken fake_finding/mu);
  assert.doesNotMatch(out, /[\u001b\u009b]/u);
  assert.match(out, /Eve\\u000a {2}broken fake_finding \\u001b\[2J\\u009b/u);
});

test("every kind of late client telemetry keeps its Episode: stats over TCP, an unclean socket close, a refused upload", async () => {
  const base = { tenant: TENANT, participant: "p", rows: 3, os: [], family: [], country: [], rtt_p50: null, rtt_max: null, stats: 0, tcp: 0, recoveries: 0 };
  const telemetry = [
    { ...base, episode_id: id("f1"), stats: 10, tcp: 10, rtt_p50: 900, rtt_max: 900 },
    { ...base, episode_id: id("f2"), abnormal_closes: ["1006"], abnormal_close_count: 1 },
    { ...base, episode_id: id("f3"), rejected: ["participant_gone"], rejected_count: 1 },
  ];
  const out = (await run(["sweep", "--live"], { stores: stores({ episodes: [], reports: [], telemetry }), now: NOW })).out;
  for (const episode of ["f1", "f2", "f3"]) assert.match(out, new RegExp(`^episode ${id(episode)} `, "mu"), out);
  assert.match(out, /^ {2}degraded sync_socket_closed /mu);
  assert.match(out, /^ {2}note telemetry_refused /mu);
});

test("each seat of a guest who rejoined says why its join failed, how long they were away, and how it ended", async () => {
  const keyed = { metadata: { principal: "student:s1" } };
  const iso = (/** @type {string} */ clock) => `2026-12-07T${clock}Z`;
  const first = seat(id("d1"), "Guest", { ...keyed, created_at: iso("13:00:00"), joined_at: iso("13:00:05"), left_at: iso("14:13:20"), left_reason: "left" });
  const failed = seat(id("d2"), "Guest", { ...keyed, created_at: iso("14:13:37"), joined_at: null, left_at: iso("14:14:30"), left_reason: null });
  const live = seat(id("d3"), "Guest", { ...keyed, created_at: iso("14:14:10"), joined_at: iso("14:17:24"), left_at: null, left_reason: null });
  const base = { tenant: TENANT, episode_id: HEALTHY, rows: 10, os: ["linux"], family: ["firefox"], country: ["PK"], rtt_p50: null, rtt_max: null, stats: 0, tcp: 0, recoveries: 0 };
  const telemetry = [
    { ...base, participant: participantHash(id("d1")), hidden_at: Date.parse(iso("14:13:30")) * 1e6, hiddens: ["s1:4397000"], leaving_at: Date.parse(iso("14:13:30")) * 1e6, leavings: ["s1:4400000"] },
    { ...base, participant: participantHash(id("d2")), connect_failed: 11, join_closes: Array(11).fill("1006"), failed_at: iso("14:14:08"), failed_codes: ["sync_start_failed"] },
    { ...base, participant: participantHash(id("d3")), connect_failed: 5, dial_timeouts: 2, live_at: iso("14:17:24"), lives: ["s3:190000"], media_http: ["s3:20000:503", "s3:900000:502"], abnormal_closes: ["1006"], abnormal_close_count: 1 },
  ];
  const out = (await run(["sweep", "--live"], { stores: stores({ episodes: [episode(HEALTHY, [first, failed, live])], reports: [], telemetry }), now: NOW })).out;
  const seats = out.split("\n").filter((line) => line.startsWith("  note seat "));
  assert.equal(seats.length, 3, out);
  assert.match(seats[0], /made 13:00:00Z, joined 13:00:05Z, left 14:13:20Z \(left; the client chose to leave by 14:13:30Z, 3 s after its page went hidden and did not say why\)$/u, "Axiom's aggregated times are epoch nanoseconds; both rows came in one upload, so the gap is the client's own");
  assert.match(seats[1], /17 s after the seat before it left, failed to join by 14:14:08Z with sync_start_failed after 11 failed Sync connects, close 1006 x11 \(closed with no close frame/u);
  assert.match(
    seats[2],
    /while the seat before it was still open \(it left 14:14:30Z\), live by 14:17:24Z after 5 failed Sync connects; 2 Sync dial timeouts \(the Sync socket did not open in time\); media HTTP 503$/u,
    "the 502 came after it went live, and a close on the live call is not join trouble",
  );
});

test("a time reads the same from Postgres text and from Axiom's aggregated epoch nanoseconds, so the latest seat is the latest", () => {
  const text = "2026-12-08T08:17:24.651Z";
  assert.equal(timeMs(Date.parse(text) * 1e6), Date.parse(text));
  assert.equal(timeMs(text), Date.parse(text));
  assert.ok(Number.isNaN(timeMs(null)));
});
