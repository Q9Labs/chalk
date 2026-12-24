// @ts-check
// `diagnose sweep`: every Episode open in a window, judged by the call engine, flagged ones first, with who had which problem on which
// device. Every id, name and row here is made up.
import assert from "node:assert/strict";
import test from "node:test";
import { run } from "../diagnose.mjs";
import { roleOf } from "../seats.mjs";
import { episodeRows, lessonRows, serverRows, sweepStores, telemetryRow } from "./sweep-fixture.mjs";
import { realStores } from "./stores.mjs";
import { sweepQueries, timeMs } from "./sweep-read.mjs";

/** @typedef {import("./sweep-fixture.mjs").FixtureSeat} FixtureSeat */

const TENANT = "5e000000-0000-4000-8000-000000000001";
const PROBER = "5e000000-0000-4000-8000-0000000000fb";
const id = (/** @type {string} */ tail) => `5e000000-0000-4000-8000-${tail.padStart(12, "0")}`;
const NOW = Date.parse("2026-12-07T15:00:00Z");
const at = (/** @type {number} */ minutes) => new Date(NOW - minutes * 60_000).toISOString();

/** @param {string} participant @param {string} name @param {Partial<FixtureSeat>} [extra] @returns {FixtureSeat} */
const seat = (participant, name, extra = {}) => ({ participant, name, role: "collaborator", metadata: null, identity: null, account: null, created_at: at(28), joined_at: at(28), left_at: at(5), left_reason: "left", ...extra });
/** @param {string} episode @param {FixtureSeat[]} seats @param {object[]} [recordings] @param {object} [extra] */
const episode = (episode, seats, recordings = [], extra = {}) => [
  ...episodeRows({ id: episode, tenant: TENANT, tenant_name: "Customer", created_at: at(29), ended_at: at(4), end_reason: "linger_expired", seats, recordings: /** @type {any} */ (recordings), ...extra }),
  ...serverRows(episode, TENANT, at(25)),
];
/** A client row of one seat. @param {string} episode @param {string} participant @param {number} minutes @param {string} type @param {Record<string, unknown>} [fields] */
const sent = (episode, participant, minutes, type, fields = {}) => telemetryRow({ episode, tenant: TENANT, participant, at: at(minutes), type, ...fields });
/** Five call_stats samples of a seat. @param {string} episode @param {string} participant @param {Record<string, unknown>} fields */
const stats = (episode, participant, fields) =>
  [20, 18, 16, 14, 12].map((minutes) => sent(episode, participant, minutes, "call_stats", { connection_id: `conn-${participant.slice(-4)}`, window_ms: 10_000, elapsed_ms: (30 - minutes) * 60_000, send_bitrate_kbps: 30, recv_bitrate_kbps: 30, available_incoming_kbps: 5000, ...fields }));

const TEACHER = id("a1");
const ADMIN = id("a2");
const STUDENT = id("a3");
const STUCK = id("e1");
const RECORDED = id("e2");
const HEALTHY = id("e3");

const READ = [
  ...episode(STUCK, [seat(TEACHER, "Teacher", { metadata: { principal: "teacher:t1" } }), seat(ADMIN, "Admin", { role: "owner", metadata: { role: "admin" } })]),
  ...episode(RECORDED, [seat(STUDENT, "Student")], [{ id: id("r1"), status: "failed", failure_code: "render_resolve_input_failed", jobs: [{ kind: "render", state: "terminal_failure", error_code: "render_resolve_input_failed" }] }]),
  ...episode(HEALTHY, [seat(id("a4"), "Quiet")]),
  sent(STUCK, ADMIN, 20, "audio_receive_stuck", { source: "microphone", receive_state: "announced", play_result: "NotAllowedError", duration_ms: 20_000 }),
  ...stats(STUCK, ADMIN, { client_os: "windows", client_family: "chrome", country: "PK", rtt_ms: 92, connection_type: "tcp" }),
  ...stats(STUCK, TEACHER, { rtt_ms: 60 }),
  ...stats(RECORDED, STUDENT, { rtt_ms: 60 }),
  ...stats(HEALTHY, id("a4"), { rtt_ms: 60 }),
];

/** @param {readonly Record<string, any>[]} rows @param {string[]} [argv] */
const sweepJson = async (rows, argv = []) => JSON.parse((await run(["sweep", "--live", "--json", ...argv], { stores: sweepStores(rows), now: NOW })).out);

test("the sweep lists the Episodes with a finding, with dated findings and next: lines, and one line for the clean one", async () => {
  const result = await run(["sweep", "--live", "--tenant", TENANT, "--since", "30m"], { stores: sweepStores(READ), now: NOW });
  assert.equal(result.code, 0, result.err);
  const lines = result.out.split("\n");
  assert.match(lines[0], /^sweep window=2026-12-07T14:30Z\.\.2026-12-07T15:00Z tenant=5e000000\S+ episodes=3 broken=2 degraded=0 unknown=0 clean=1 synthetic=0 /u);
  assert.match(result.out, new RegExp(`^episode ${STUCK} outcome=broken tenant=Customer seats=2 people=2 start=2026-12-07T14:31Z end=2026-12-07T14:56Z\\(linger_expired\\)$`, "mu"));
  assert.match(result.out, /^ {2}broken autoplay_blocked "Admin" 2026-12-07T14:40Z could not hear the microphone for 20 s; the browser blocked playback until the viewer clicks the page/mu);
  assert.match(result.out, /^ {2}degraded tcp_fallback "Admin" 2026-12-07T14:40Z sent 5 of 5 stats samples over TCP/mu);
  assert.match(result.out, /^ {2}person Admin role=admin\/owner seats=1 device=windows browser=chrome country=PK rtt=92ms max=92ms tcp=5$/mu);
  assert.match(result.out, new RegExp(`^  next: diagnose --live --tenant ${TENANT} --episode ${STUCK}$`, "mu"));
  assert.match(result.out, /^ {2}broken recording_failed recording \S+ 2026-12-07T14:31Z the Recording failed: render_resolve_input_failed; jobs render=terminal_failure\(render_resolve_input_failed\)$/mu);
  assert.match(result.out, new RegExp(`^  next: diagnose check --live --tenant ${TENANT} --recording ${id("r1")}$`, "mu"));
  const healthy = lines.filter((line) => line.includes(HEALTHY));
  assert.equal(healthy.length, 1, "a clean Episode is one line with no next:");
  assert.match(healthy[0], /outcome=clean/u);
  assert.ok(lines.indexOf(healthy[0]) > lines.findIndex((line) => line.includes(RECORDED)), "flagged Episodes come first");
});

test("a seat the same person got seconds after leaving that never joined is a ghost seat; each seat of a rejoin gets its story; neither breaks the call", async () => {
  const keyed = { metadata: { principal: "teacher:t1" } };
  const back = seat(id("b2"), "Teacher", { ...keyed, created_at: at(5), joined_at: at(4.5), left_at: at(4) });
  const ghost = seat(id("b3"), "Teacher", { ...keyed, created_at: new Date(Date.parse(at(4)) + 2_000).toISOString(), joined_at: null, left_at: at(2), left_reason: null });
  const rows = [...episode(HEALTHY, [seat(TEACHER, "Teacher", keyed), back, ghost]), ...stats(HEALTHY, TEACHER, { rtt_ms: 50 }), sent(HEALTHY, id("b2"), 4.5, "state_changed", { state: "live" })];
  const [judged] = (await sweepJson(rows)).episodes;
  assert.deepEqual(judged.findings.map((/** @type {{ code: string }} */ finding) => finding.code).toSorted(), ["ghost_seat", "seat", "seat", "seat"]);
  assert.ok(!["broken", "degraded"].includes(judged.outcome), judged.outcome);
  assert.equal(judged.people.length, 1, "three seats of one person are one person");
  assert.equal(judged.people[0].role, "teacher/collaborator");
});

test("an empty window prints none and exits 0; --strict exits 3 only when something is flagged", async () => {
  const empty = await run(["sweep", "--live", "--strict"], { stores: sweepStores([]), now: NOW });
  assert.equal(empty.code, 0);
  assert.match(empty.out, /^none: no Episode was open in the window$/mu);
  assert.equal((await run(["sweep", "--live", "--strict"], { stores: sweepStores(READ), now: NOW })).code, 3);
});

test("usage mistakes exit 64 before any store is read", async () => {
  const untouchable = /** @type {import("./stores.mjs").Stores} */ (new Proxy({}, { get: () => assert.fail("a usage mistake read a store") }));
  const mistakes = [
    ["sweep"],
    ["sweep", "--live", "--since", "30s"],
    ["sweep", "--live", "--tenant", "TH"],
    ["sweep", "--live", "--from", "2026-12-07T13:00Z"],
    ["sweep", "--live", "--episode", HEALTHY],
    ["sweep", "--live", "--exclude-tenant", "x"],
    ["sweep", "--live", "--tenant", TENANT, "--tenant", PROBER],
    ["sweep", "--live", "--tenant", "--json"],
  ];
  for (const argv of mistakes) assert.equal((await run(argv, { stores: untouchable, now: NOW })).code, 64, argv.join(" "));
});

test("the sweep reads the window's rows that name an Episode, the node's media stats apart, within the Tenants asked for", () => {
  const [events, media] = sweepQueries({ from_ms: 0, to_ms: 1, tenant: TENANT, exclude: [PROBER] });
  assert.match(events, new RegExp(`^where isnotempty\\(\\['attributes.episode_id'\\]\\) and \\['attributes.tenant_id'\\] == '${TENANT}' and \\['attributes.tenant_id'\\] !in \\('${PROBER}'\\) and not \\(`, "u"));
  assert.match(media, /and \['attributes\.event'\] startswith 'sfu\.media\.'$/u);
});

test("a log file answers the sweep offline, Postgres rows and log rows alike", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "sweep-"));
  try {
    await writeFile(join(dir, "rows.jsonl"), READ.map((row) => JSON.stringify(row)).join("\n"));
    const result = await run(["sweep", "--live", "--json"], { stores: realStores({ CHALK_LOG_FILE: join(dir, "rows.jsonl") }), now: NOW });
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(
      JSON.parse(result.out).episodes.map((/** @type {{ outcome: string }} */ one) => one.outcome),
      ["broken", "broken", "clean"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a role comes from the seat's metadata when the Tenant set one", () => {
  const of = (/** @type {Partial<FixtureSeat>} */ extra) => roleOf(/** @type {any} */ ({ ...seat(TEACHER, "T"), ...extra }));
  assert.equal(of({ role: "owner", metadata: { role: "admin" } }), "admin/owner");
  assert.equal(of({ metadata: { key: "student:abc" } }), "student/collaborator");
  assert.equal(of({ metadata: { note: "free text here" } }), "collaborator");
});

test("a deleted Recording is not overdue, two people who share metadata stay two, and a person's round trip is their latest seat's", async () => {
  const shared = { metadata: { role: "student" } };
  const first = seat(id("c1"), "Alice", { ...shared, left_at: at(20) });
  const back = seat(id("c2"), "Alice", { ...shared, created_at: at(19), joined_at: at(19), left_at: at(5) });
  const rows = [...episode(HEALTHY, [first, back, seat(id("c3"), "Bob", shared)], [{ id: id("r2"), status: "deleted", jobs: [] }]), sent(HEALTHY, id("c1"), 21, "call_stats", { rtt_ms: 900 }), sent(HEALTHY, id("c2"), 6, "call_stats", { rtt_ms: 50 })];
  const [judged] = (await sweepJson(rows)).episodes;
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
  const waiting = { id: id("r3"), status: "pending", render_mode: "on_demand", pipeline_state: "capture_complete", jobs: [{ kind: "capture", state: "succeeded", error_code: null }] };
  const stalled = { ...waiting, id: id("r4"), render_mode: "automatic", pipeline_state: "render_queued" };
  const [judged] = (await sweepJson(episode(HEALTHY, [seat(id("d1"), "Quiet")], [waiting, stalled], { ended_at: at(180), created_at: at(200) }), ["--since", "4h"])).episodes;
  assert.deepEqual(
    judged.findings.filter((/** @type {{ code: string }} */ finding) => finding.code.startsWith("recording_")).map((/** @type {{ code: string, who: string }} */ finding) => `${finding.code} ${finding.who}`),
    [`recording_not_completed recording ${id("r4")}`],
  );
});

test("a --tenant uuid in capitals reads as the lowercase id the stores hold, and each --exclude-tenant is kept", async () => {
  /** @type {import("./sweep-read.mjs").SweepWindow[]} */
  const asked = [];
  await run(["sweep", "--live", "--tenant", TENANT.toUpperCase(), "--exclude-tenant", PROBER, "--exclude-tenant", id("ff")], { stores: sweepStores([], asked), now: NOW });
  assert.equal(asked[0].tenant, TENANT);
  assert.deepEqual(asked[0].exclude, [PROBER, id("ff")]);
});

test("a partial Axiom answer is a store error, never a short read", async () => {
  const partial = async () => new Response(JSON.stringify({ status: { isPartial: true }, matches: [], tables: [{ fields: [], columns: [] }] }), { status: 200 });
  const live = realStores({ AXIOM_TOKEN: "t", CHALK_LOG_DATASET: "d" }, /** @type {typeof fetch} */ (partial));
  await assert.rejects(live.rows(HEALTHY, { from_ms: NOW - 60_000, to_ms: NOW }), /Axiom returned a partial result/u);
});

test("a seat's own telemetry flags reconnects, unclean socket closes and a slow round trip, and notes refused uploads", async () => {
  const rows = [
    ...READ,
    ...stats(STUCK, TEACHER, { rtt_ms: 420 }),
    ...stats(STUCK, TEACHER, { rtt_ms: 420 }),
    sent(STUCK, TEACHER, 15, "recovery_attempt", { mechanism: "ice_restart" }),
    sent(STUCK, TEACHER, 14, "recovery_attempt", { mechanism: "ice_restart" }),
    ...["1006", "1006", "1008"].map((code) => sent(STUCK, TEACHER, 13, "sync_socket_close", { close_code: code })),
    sent(STUCK, TEACHER, 10, "call_stats", { event: "sdk.telemetry.rejected", reason: "participant_gone" }),
  ];
  const { out } = await run(["sweep", "--live"], { stores: sweepStores(rows), now: NOW });
  assert.match(out, /^ {2}degraded reconnect "Teacher" \S+ tried to reconnect media with an ICE restart 2 times and reported no success/mu);
  assert.match(out, /^ {2}degraded sync_socket_closed "Teacher" \S+ had its Sync socket closed with 1006x2 1008x1/mu);
  assert.match(out, /^ {2}degraded high_rtt "Teacher" \S+ had a median round trip of 420 ms, above the healthy 300 ms/mu);
  assert.match(out, /^ {2}note telemetry_refused "Teacher" \S+ had uploads the API refused: participant_gonex1/mu);
});

test("synthetic traffic folds into one line per Tenant, and --tenant opens it", async () => {
  const probe = episodeRows({ id: id("e9"), tenant: PROBER, tenant_name: "Chalk Synthetic Prober", created_at: at(29), ended_at: at(4), seats: [seat(id("p1"), "probe")] });
  const agents = episodeRows({ id: id("e8"), tenant: id("77"), tenant_name: "Acme", created_at: at(29), ended_at: at(4), seats: [seat(id("p2"), "bot", { identity: id("i2"), identity_kind: "agent" })] });
  const rows = [...READ, ...probe, ...agents];
  const { out } = await run(["sweep", "--live"], { stores: sweepStores(rows), now: NOW });
  assert.match(out.split("\n")[0], / episodes=3 .* synthetic=2 /u);
  assert.match(out, new RegExp(`^synthetic tenant="Chalk Synthetic Prober" episodes=1 .* next: diagnose sweep --live --tenant ${PROBER}$`, "mu"));
  assert.doesNotMatch(out, new RegExp(`^episode ${id("e9")}`, "mu"));
  const opened = await run(["sweep", "--live", "--tenant", PROBER], { stores: sweepStores(rows), now: NOW });
  assert.match(opened.out, new RegExp(`^episode ${id("e9")} .* traffic=synthetic `, "mu"));
  assert.deepEqual(
    (await sweepJson(rows)).episodes
      .filter((/** @type {{ traffic: string }} */ one) => one.traffic === "synthetic")
      .map((/** @type {{ id: string }} */ one) => one.id)
      .toSorted(),
    [id("e8"), id("e9")],
  );
});

test("the sweep says what separates the bad calls it shows from the clean ones, in text and in --json", async () => {
  const bad = [1, 2, 3].flatMap((n) => lessonRows(n, { now: NOW, tenant: TENANT, os: "ios", region: "sgp", failed: true }));
  const clean = [4, 5, 6, 7].flatMap((n) => lessonRows(n, { now: NOW, tenant: TENANT, failed: false }));
  const lines = (await run(["sweep", "--live"], { stores: sweepStores([...bad, ...clean]), now: NOW })).out.split("\n");
  assert.match(lines[2], /^outliers bad=3 clean=4 note: /u);
  assert.equal(lines[3], "outlier field=region by=calls shift=1.00 top=sgp(100% bad 3/3 vs 0% clean 0/4),fra(0% bad 0/3 vs 100% clean 4/4)");
  assert.equal(lines[4], "outlier field=os by=people shift=1.00 top=ios(100% bad 6/6 vs 0% clean 0/8),windows(0% bad 0/6 vs 100% clean 8/8)");
  assert.match(lines[5], /^episode /u);
  const { version, outliers } = await sweepJson([...bad, ...clean]);
  assert.deepEqual([version, outliers.bad, outliers.clean], [1, 3, 4]);
  const values = [1, -1].map((shift) => (shift > 0 ? { value: "sgp", shift, bad: 3, clean: 0 } : { value: "fra", shift, bad: 0, clean: 4 }));
  assert.deepEqual(outliers.fields[0], { field: "region", by: "calls", shift: 1, bad_total: 3, clean_total: 4, values });
});

test("two public-link guests who share a name stay two people; a guest the Tenant keyed rejoining stays one", async () => {
  const keyed = { metadata: { principal: "student:s1" } };
  const [judged] = (await sweepJson(episode(HEALTHY, [seat(id("c1"), "Guest"), seat(id("c2"), "Guest"), seat(id("c3"), "Student", keyed), seat(id("c4"), "Student", keyed)]))).episodes;
  assert.deepEqual(
    judged.people.map((/** @type {{ name: string, seats: number }} */ person) => `${person.name}x${person.seats}`),
    ["Guestx1", "Guestx1", "Studentx2"],
  );
});

test("a name with a newline, an ANSI escape or a C1 code prints escaped, so it can't fake a line", async () => {
  const rows = [...episode(STUCK, [seat(ADMIN, "Eve\n  broken fake_finding \u001b[2J\u009b")]), sent(STUCK, ADMIN, 20, "audio_receive_stuck", { source: "microphone", receive_state: "announced", duration_ms: 20_000 })];
  const { out } = await run(["sweep", "--live", "--tenant", TENANT], { stores: sweepStores(rows), now: NOW });
  assert.doesNotMatch(out, /^ {2}broken fake_finding/mu);
  assert.ok(!out.includes("\u001b") && !out.includes("\u009b"));
  assert.match(out, /Eve\\u000a {2}broken fake_finding \\u001b\[2J\\u009b/u);
});

test("each seat of a guest who rejoined says why its join failed, how long they were away, and how it ended", async () => {
  const keyed = { metadata: { principal: "student:s1" } };
  const iso = (/** @type {string} */ clock) => `2026-12-07T${clock}Z`;
  const first = seat(id("d1"), "Guest", { ...keyed, created_at: iso("13:00:00"), joined_at: iso("13:00:05"), left_at: iso("14:13:20"), left_reason: "left" });
  const failed = seat(id("d2"), "Guest", { ...keyed, created_at: iso("14:13:37"), joined_at: null, left_at: iso("14:14:30"), left_reason: null });
  const live = seat(id("d3"), "Guest", { ...keyed, created_at: iso("14:14:10"), joined_at: iso("14:17:24"), left_at: null, left_reason: null });
  const row = (/** @type {string} */ participant, /** @type {string} */ clock, /** @type {string} */ type, /** @type {Record<string, unknown>} */ fields = {}) =>
    telemetryRow({ episode: HEALTHY, tenant: TENANT, participant, at: iso(clock), type, client_os: "linux", client_family: "firefox", country: "PK", ...fields });
  const rows = [
    ...episode(HEALTHY, [first, failed, live], [], { created_at: iso("12:59:00"), ended_at: null }),
    row(id("d1"), "14:13:30", "platform_changed", { platform_state: "hidden", source_id: "s1", elapsed_ms: 4_397_000 }),
    row(id("d1"), "14:13:30", "state_changed", { state: "leaving", source_id: "s1", elapsed_ms: 4_400_000 }),
    ...Array.from({ length: 11 }, () => row(id("d2"), "14:14:00", "sync_connect_failed", { state: "joining", close_code: "1006" })),
    row(id("d2"), "14:14:08", "connection_failed", { state: "joining", code: "sync_start_failed" }),
    ...Array.from({ length: 5 }, () => row(id("d3"), "14:16:00", "sync_connect_failed", { state: "joining" })),
    ...Array.from({ length: 2 }, () => row(id("d3"), "14:16:00", "sync_dial_timeout", { state: "joining" })),
    row(id("d3"), "14:14:30", "media_http_error", { http_status: "503", source_id: "s3", elapsed_ms: 20_000 }),
    row(id("d3"), "14:17:24", "state_changed", { state: "live", source_id: "s3", elapsed_ms: 190_000 }),
    row(id("d3"), "14:29:00", "media_http_error", { http_status: "502", source_id: "s3", elapsed_ms: 900_000 }),
    row(id("d3"), "14:30:00", "sync_socket_close", { close_code: "1006" }),
  ];
  const { out } = await run(["sweep", "--live", "--since", "3h"], { stores: sweepStores(rows), now: NOW });
  const seats = out.split("\n").filter((line) => line.startsWith("  note seat "));
  assert.equal(seats.length, 3, out);
  assert.match(seats[0], /made 13:00:00Z, joined 13:00:05Z, left 14:13:20Z \(left; the client chose to leave by 14:13:30Z, 3 s after its page went hidden and did not say why\)/u);
  assert.match(seats[1], /17 s after the seat before it left, failed to join by 14:14:08Z with sync_start_failed after 11 failed Sync connects, close 1006 x11 \(closed with no close frame/u);
  assert.match(
    seats[2],
    /while the seat before it was still open \(it left 14:14:30Z\), live by 14:17:24Z after 5 failed Sync connects; 2 Sync dial timeouts \(the Sync socket did not open in time\); media HTTP 503/u,
    "the 502 came after it went live, and a close on the live call is not join trouble",
  );
});

test("a time reads the same from Postgres text and from Axiom's epoch nanoseconds", () => {
  const text = "2026-12-08T08:17:24.651Z";
  assert.equal(timeMs(Date.parse(text) * 1e6), Date.parse(text));
  assert.equal(timeMs(text), Date.parse(text));
  assert.ok(Number.isNaN(timeMs(null)));
});

test("a run of one-seat Episodes of one Tenant folds into a burst line, and --strict ignores it", async () => {
  const visitor = (/** @type {number} */ n) => episodeRows({ id: id(`b${n}`), tenant: id("99"), tenant_name: "Public Spaces", created_at: at(40 - n * 2), ended_at: at(30 - n * 2), seats: [seat(id(`v${n}`), `visitor${n}`, { joined_at: null })] });
  const rows = [...READ, ...[1, 2, 3, 4, 5].flatMap(visitor)];
  const { out, code } = await run(["sweep", "--live", "--strict"], { stores: sweepStores(rows), now: NOW });
  assert.match(out.split("\n")[0], / synthetic=0 burst=5 /u);
  assert.match(out, new RegExp(`^burst tenant="Public Spaces" episodes=5 .* codes=\\S+ from=\\S+ to=\\S+ next: diagnose sweep --live --tenant ${id("99")}$`, "mu"));
  assert.doesNotMatch(out, new RegExp(`^episode ${id("b1")}`, "mu"));
  assert.equal(code, (await run(["sweep", "--live", "--strict"], { stores: sweepStores(READ), now: NOW })).code);
  const four = await run(["sweep", "--live"], { stores: sweepStores([...READ, ...[1, 2, 3, 4].flatMap(visitor)]), now: NOW });
  assert.match(four.out, new RegExp(`^episode ${id("b1")} `, "mu"));
});
