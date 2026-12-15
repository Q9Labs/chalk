// @ts-check
// Three things a real call showed the engine could not say: which kind of reconnect a seat made and why, the person an operator is
// looking for by name, and a person locked out by Sync joins that kept failing. Every id and name is made up.
import assert from "node:assert/strict";
import test from "node:test";
import { run } from "../diagnose.mjs";
import { diagnoseRows } from "../index.mjs";
import { render } from "../render.mjs";
import { normalizeRow } from "../rows.mjs";
import { seatTelemetry } from "../seat-telemetry.mjs";
import { reconnectText, syncSockets } from "../signals.mjs";
import { episodeRows, serverRows, sweepStores, telemetryRow } from "./sweep-fixture.mjs";

/** @typedef {import("./sweep-fixture.mjs").FixtureSeat} FixtureSeat */
/** @typedef {Record<string, any>[]} Rows */

const TENANT = "5f000000-0000-4000-8000-000000000001";
const id = (/** @type {string} */ tail) => `5f000000-0000-4000-8000-${tail.padStart(12, "0")}`;
const NOW = Date.parse("2026-12-07T15:00:00Z");
const at = (/** @type {number} */ minutes) => new Date(NOW - minutes * 60_000).toISOString();
const clock = (/** @type {number} */ minutes) => `${at(minutes).slice(11, 19)}Z`;
/** @param {string} tail @param {Partial<FixtureSeat>} [extra] @returns {FixtureSeat} */
const seat = (tail, extra = {}) => ({ participant: id(tail), name: "Student", role: "participant", metadata: { principal: "student:s1" }, identity: null, account: null, created_at: at(28), joined_at: null, left_at: null, left_reason: null, ...extra });
/** A client telemetry row of a seat in Episode e1. @param {string} tail @param {number} minutes @param {string} type @param {Record<string, unknown>} [fields] */
const sent = (tail, minutes, type, fields = {}) => telemetryRow({ episode: id("e1"), tenant: TENANT, participant: id(tail), at: at(minutes), type, ...fields });
/** One of Sync's own socket records for a seat in Episode e1. @param {string} tail @param {number} minutes @param {string} event @param {Record<string, unknown>} [fields] */
const syncRecord = (tail, minutes, event, fields = {}) => ({ ...telemetryRow({ episode: id("e1"), tenant: TENANT, participant: id(tail), at: at(minutes), type: "", event, ...fields }), service: { name: "chalk-sync" } });
/** @param {FixtureSeat[]} seats @param {Rows} rows @param {string} [episode] @param {string} [tenantName] */
const world = (seats, rows, episode = id("e1"), tenantName = "Customer") => [...episodeRows({ id: episode, tenant: TENANT, tenant_name: tenantName, created_at: at(29), seats }), ...serverRows(episode, TENANT, at(29)), ...rows];

/** One of Sync's trace spans for a seat in Episode e1. @param {string} tail @param {number} minutes @param {string} event @param {Record<string, unknown>} [fields] */
const span = (tail, minutes, event, fields = {}) => ({ ...syncRecord(tail, minutes, event, fields), name: event });
/** Raw rows as `diagnose call` normalizes them. @param {Rows} raw */
const engineRows = (raw) => raw.map((row) => normalizeRow(row, String(row.event ?? "").startsWith("db.") ? "db" : "api"));
/** The engine `diagnose call` runs, over Episode e1's raw rows. @param {Rows} raw */
const engine = (raw) => diagnoseRows(id("e1"), engineRows(raw), [], { now: NOW });

/** @param {Rows} rows @param {string[]} [argv] */
async function sweep(rows, argv = []) {
  const result = await run(["sweep", "--live", "--json", ...argv], { stores: sweepStores(rows), now: NOW });
  return JSON.parse(result.out);
}

test("a reconnect says Sync or media by its mechanism, with each outage and the platform change just before it", () => {
  const rows = [
    sent("a1", 20, "platform_changed", { platform_state: "offline", elapsed_ms: 1000 }),
    sent("a1", 20, "recovery_attempt", { mechanism: "sync_reconnect", elapsed_ms: 3000 }),
    sent("a1", 20, "recovery_succeeded", { mechanism: "sync_reconnect", outage_ms: 4300, elapsed_ms: 7300 }),
    sent("a1", 19, "recovery_attempt", { mechanism: "sync_reconnect", elapsed_ms: 60_000 }),
    sent("a1", 19, "recovery_succeeded", { mechanism: "sync_reconnect", outage_ms: 2800, elapsed_ms: 62_800 }),
    sent("a1", 18, "recovery_attempt", { mechanism: "media_reconnect", elapsed_ms: 120_000 }),
  ].map((row) => normalizeRow(row));
  const [sums] = seatTelemetry(rows);
  assert.equal(sums.recoveries, 3);
  assert.equal(reconnectText(sums), "reconnected Sync 2 times (outages 4.3 s, 2.8 s; 1 after the browser went offline) and tried to reconnect media 1 time and reported no success");
  // A change more than five seconds before, or on another page load's clock, is not the trigger.
  const far = seatTelemetry(
    [sent("a1", 20, "platform_changed", { platform_state: "hidden", elapsed_ms: 1000 }), sent("a1", 20, "recovery_attempt", { mechanism: "media_reconnect", elapsed_ms: 9000 }), sent("a1", 20, "recovery_attempt", { mechanism: "media_reconnect", elapsed_ms: 1500, source_id: "src-other" })].map(
      (row) => normalizeRow(row),
    ),
  )[0];
  assert.equal(reconnectText(far), "tried to reconnect media 2 times and reported no success");
  const shown = seatTelemetry(
    [sent("a1", 20, "platform_changed", { platform_state: "visible", elapsed_ms: 1000 }), sent("a1", 20, "recovery_attempt", { mechanism: "ice_restart", elapsed_ms: 1200 }), sent("a1", 20, "recovery_succeeded", { mechanism: "ice_restart", outage_ms: 900, elapsed_ms: 2100 })].map((row) =>
      normalizeRow(row),
    ),
  )[0];
  assert.equal(reconnectText(shown), "reconnected media with an ICE restart 1 time (outage 0.9 s; as the tab came back into view)");
});

test("the sweep's reconnect finding keeps the reported, not ledger-checked marker", async () => {
  const seats = [seat("a1", { joined_at: at(28) })];
  const rows = [sent("a1", 27, "state_changed", { state: "live" }), sent("a1", 20, "recovery_attempt", { mechanism: "sync_reconnect", elapsed_ms: 3000 }), sent("a1", 20, "recovery_succeeded", { mechanism: "sync_reconnect", outage_ms: 4300, elapsed_ms: 7300 })];
  const [episode] = (await sweep(world(seats, rows))).episodes;
  const reconnect = episode.findings.find((/** @type {{ code: string }} */ f) => f.code === "reconnect");
  assert.match(reconnect.detail, /^reconnected Sync 1 time \(outage 4\.3 s\); .*\(reported, not ledger-checked\)$/u);
  assert.doesNotMatch(reconnect.detail, /media/u);
});

/** A seat whose client dialled Sync while joining and gave up, never live. @param {string} tail @param {number} minutes */
const stalled = (tail, minutes) => [
  sent(tail, minutes, "state_changed", { state: "joining" }),
  sent(tail, minutes, "sync_dial_timeout", { state: "joining", sync_host: "sync.example" }),
  sent(tail, minutes - 0.2, "sync_connect_failed", { state: "joining", close_code: "1006" }),
  sent(tail, minutes - 0.3, "connection_failed", { state: "joining", code: "sync_unreachable" }),
];
/** Three seats of one student that each failed to open Sync, then a fourth that got in; a teacher who opened Sync cleanly. */
const lockout = () => {
  const seats = [
    seat("t1", { name: "Teacher", role: "host", metadata: { principal: "teacher:t1" }, created_at: at(29), joined_at: at(29) }),
    seat("a1", { created_at: at(28), left_at: at(27) }),
    seat("a2", { created_at: at(26.5), left_at: at(25.5) }),
    seat("a3", { created_at: at(25), left_at: at(24) }),
    seat("a4", { created_at: at(23.5), joined_at: at(23.4) }),
  ];
  const rows = [sent("t1", 29, "state_changed", { state: "live" }), syncRecord("t1", 29, "sync.socket.live"), ...stalled("a1", 28), ...stalled("a2", 26.5), ...stalled("a3", 25), sent("a4", 23.4, "state_changed", { state: "live" }), syncRecord("a4", 23.4, "sync.socket.live")];
  return { seats, rows };
};

test("repeated failed Sync joins are a broken sync_join_loop even after a later seat gets in", async () => {
  const { seats, rows } = lockout();
  const [episode] = (await sweep(world(seats, rows))).episodes;
  assert.equal(episode.outcome, "broken");
  const loop = episode.findings.find((/** @type {{ code: string }} */ f) => f.code === "sync_join_loop");
  assert.equal(loop?.level, "broken", "a later seat getting in does not soften a lockout");
  assert.equal(loop.recovered, false);
  assert.match(loop.detail, /^3 seats in a row could not open Sync while joining, over 4\.\d min \(3 Sync dial timeouts, 3 failed Sync connects \(close 1006 x3\)\), so the person was locked out of the call; a later seat got in by \d\d:\d\d:\d\dZ, but only after that lockout; /u);
});

test("the sweep reads only Sync's relayed facts, which Sync writes after admission, so their absence never blames the network", async () => {
  const { seats, rows } = lockout();
  const [episode] = (await sweep(world(seats, rows))).episodes;
  const loop = episode.findings.find((/** @type {{ code: string }} */ f) => f.code === "sync_join_loop");
  assert.match(
    loop.detail,
    /Sync's relayed socket records hold nothing for any of these 3 seats, but Sync writes them only after it admits a socket, so a socket it rejected earlier leaves none and whether these upgrades reached Sync is unknown here; diagnose call reads Sync's traces and can tell$/u,
  );
  assert.doesNotMatch(loop.detail, /stalled|network/u);
  const story = episode.findings.find((/** @type {{ code: string, detail: string }} */ f) => f.code === "seat" && f.detail.startsWith(`made ${clock(28)}`));
  assert.match(story.detail, /Sync's relayed socket records hold nothing for this seat, which does not rule out a rejection before admission/u);
  assert.doesNotMatch(story.detail, /never reached Sync/u);
});

test("a failed seat Sync took and closed reads apart from a stall, and no Sync records at all leave the question open", async () => {
  const { seats, rows } = lockout();
  const closed = [...rows, syncRecord("a2", 26.4, "sync.socket.closed", { sync_close_reason: "admission_rejected", socket_phase: "awaiting_attachment" })];
  const [seen] = (await sweep(world(seats, closed))).episodes;
  const loop = seen.findings.find((/** @type {{ code: string }} */ f) => f.code === "sync_join_loop");
  assert.match(loop.detail, /Sync logged 1 of these 3 seats \(closed admission_rejected in awaiting_attachment x1\), so those upgrades reached Sync; its relayed records hold nothing for the other 2, while 2 other seats of the Episode went live in Sync around then/u);
  const story = seen.findings.find((/** @type {{ code: string, detail: string }} */ f) => f.code === "seat" && f.detail.startsWith(`made ${clock(26.5)}`));
  assert.match(story.detail, /; Sync logged this seat and closed it admission_rejected in awaiting_attachment/u);
  const blind = rows.filter((row) => !String(row.attributes.event).startsWith("sync.socket."));
  const [unknown] = (await sweep(world(seats, blind))).episodes;
  assert.match(unknown.findings.find((/** @type {{ code: string }} */ f) => f.code === "sync_join_loop").detail, /Sync's socket records did not reach this read, so whether these upgrades reached Sync is unknown/u);
});

test("a quick run of failed seats does not hide a later run that locked the person out", async () => {
  const quick = (/** @type {string} */ tail, /** @type {number} */ made) => seat(tail, { created_at: at(made), left_at: at(made - 0.1) });
  const seats = [quick("q1", 28), quick("q2", 27.85), quick("q3", 27.7), seat("w1", { created_at: at(27.5), joined_at: at(27.5), left_at: at(26) }), seat("l1", { created_at: at(25), left_at: at(23) }), seat("l2", { created_at: at(22), left_at: at(20) })];
  /** @param {string} tail @param {number} minutes */
  const fast = (tail, minutes) => stalled(tail, minutes).map((row) => ({ ...row, _time: at(minutes - 0.05), attributes: { ...row.attributes, received_at: at(minutes - 0.05) } }));
  const rows = [...fast("q1", 28), ...fast("q2", 27.85), ...fast("q3", 27.7), sent("w1", 27.5, "state_changed", { state: "live" }), ...stalled("l1", 25), ...stalled("l2", 22)];
  const [episode] = (await sweep(world(seats, rows))).episodes;
  const loop = episode.findings.find((/** @type {{ code: string }} */ f) => f.code === "sync_join_loop");
  assert.match(loop?.detail ?? "", /^2 seats in a row could not open Sync while joining, over 5\.0 min/u, "the three quick failures took under a minute; the later two kept the person out for five");
});

test("two failed joins on separate visits are not a lockout: the time the person was away is not time locked out", async () => {
  const seats = [seat("a1", { created_at: at(28), left_at: at(27.5) }), seat("a2", { created_at: at(12), left_at: at(11.5) })];
  const rows = [...stalled("a1", 28), ...stalled("a2", 12)];
  const [apart] = (await sweep(world(seats, rows))).episodes;
  assert.ok(!apart.findings.some((/** @type {{ code: string }} */ f) => f.code === "sync_join_loop"), "15 minutes passed between the two visits");
  const back = [seat("a1", { created_at: at(28), left_at: at(27) }), seat("a2", { created_at: at(25.5), left_at: at(24.5) })];
  const [retry] = (await sweep(world(back, [...stalled("a1", 28), ...stalled("a2", 25.5)]))).episodes;
  assert.ok(
    retry.findings.some((/** @type {{ code: string }} */ f) => f.code === "sync_join_loop"),
    "a retry 90 s after the last failure is the same visit",
  );
});

test("one failed Sync join fixed by the next seat, or failures inside a minute, are not a lockout", async () => {
  const seats = [seat("a1", { created_at: at(28), left_at: at(27.5) }), seat("a2", { created_at: at(27.4), joined_at: at(27.3) })];
  const once = [...stalled("a1", 28), sent("a2", 27.3, "state_changed", { state: "live" })];
  const [single] = (await sweep(world(seats, once))).episodes;
  assert.ok(!single.findings.some((/** @type {{ code: string }} */ f) => f.code === "sync_join_loop"));
  assert.notEqual(single.outcome, "broken", "the failed join recovered on the next seat");
  const quick = [seat("a1", { created_at: at(28), left_at: at(27.8) }), seat("a2", { created_at: at(27.75), left_at: at(27.6) }), seat("a3", { created_at: at(27.5), joined_at: at(27.5) })];
  const fast = [...stalled("a1", 28).map((row) => ({ ...row, _time: at(27.9), attributes: { ...row.attributes, received_at: at(27.9) } })), ...stalled("a2", 27.7).map((row) => ({ ...row, _time: at(27.65), attributes: { ...row.attributes, received_at: at(27.65) } }))];
  const [blip] = (await sweep(world(quick, fast))).episodes;
  assert.ok(!blip.findings.some((/** @type {{ code: string }} */ f) => f.code === "sync_join_loop"), "two failures inside a minute are a blip");
});

test("--person keeps the Episodes with a seat named like it, clean or synthetic, and shows each in full", async () => {
  const mine = world([seat("a1", { name: "Aisha Khan", joined_at: at(28) })], [sent("a1", 27, "state_changed", { state: "live" })]);
  const other = world([seat("b1", { name: "Bilal", joined_at: at(28) })], [telemetryRow({ episode: id("e2"), tenant: TENANT, participant: id("b1"), at: at(27), type: "state_changed", state: "live" })], id("e2"));
  const probe = world([seat("c1", { name: "aisha probe", joined_at: at(28) })], [], id("e3"), "Synthetic prober");
  const rows = [...mine, ...other, ...probe];
  const json = await sweep(rows, ["--person", "AISHA"]);
  assert.deepEqual(json.person, ["AISHA"]);
  assert.deepEqual(json.episodes.map((/** @type {{ id: string }} */ e) => e.id).toSorted(), [id("e1"), id("e3")]);
  const text = (await run(["sweep", "--live", "--person", "aisha", "--person", "nobody"], { stores: sweepStores(rows), now: NOW })).out;
  assert.match(text, /^sweep window=\S+ tenant=all person=aisha,nobody episodes=2 /mu);
  assert.match(text, /^ {2}person "Aisha Khan" role=student\/participant/mu, "a clean Episode prints in full so the person is right there");
  assert.match(text, /^ {2}person "aisha probe"/mu, "a synthetic Tenant's Episode prints too when the person is in it");
  assert.doesNotMatch(text, /Bilal/u);
  const none = (await run(["sweep", "--live", "--person", "zed"], { stores: sweepStores(rows), now: NOW })).out;
  assert.match(none, /^none: no Episode open in the window had a seat named like zed$/mu);
  const blank = await run(["sweep", "--live", "--person", " "], { stores: sweepStores(rows), now: NOW });
  assert.equal(blank.code, 64);
  assert.match(blank.err, /--person needs a name/u);
});

test("diagnose call names each seat by its display name beside the short hash, with control characters made visible", () => {
  const seats = [seat("a1", { name: "Ms Rana\n\u001b[31m", role: "host", joined_at: at(28) }), seat("a2", { name: null, joined_at: at(28) })];
  const result = engine(world(seats, []));
  const out = render({ ...result, elapsedMs: 0 });
  const hash = (/** @type {string} */ tail) => result.seats.find((one) => one.participant === id(tail))?.hash.slice(0, 8);
  assert.match(out, new RegExp(`^Participant ${hash("a1")} "Ms Rana\\\\u000a\\\\u001b\\[31m" \\(host\\): joined`, "mu"));
  assert.match(out, new RegExp(`^Participant ${hash("a2")} \\(participant\\): joined`, "mu"), "no name, no quotes");
  assert.doesNotMatch(out, /\u001b/u);
});

test("a finding and the verdict name the person beside the hash", () => {
  const { seats, rows } = lockout();
  const result = engine(world(seats, rows));
  const out = render({ ...result, elapsedMs: 0 });
  assert.match(result.verdict, /^Participant [0-9a-f]{8} "Student" 3 seats in a row could not open Sync/u);
  assert.match(out, /^ {2}Finding \(broken\): Participant [0-9a-f]{8} "Student" /mu);
});

test("diagnose call reads Sync's traces: no socket for the failed seats there says the upgrades stalled before Sync", () => {
  const { seats, rows } = lockout();
  const facts = rows.filter((row) => !String(row.attributes.event).startsWith("sync.socket."));
  const traced = [...facts, span("t1", 29, "sync.websocket.authenticated"), span("a4", 23.4, "sync.websocket.authenticated")];
  const loop = engine(world(seats, traced)).findings.find((finding) => finding.kind === "sync_join_loop");
  assert.match(loop?.experience ?? "", /Sync's traces hold no socket for any of these 3 seats while 2 other seats of the Episode reached Sync around then, so Sync was taking sockets and these upgrades stalled before they reached it/u);
  const withFacts = engine(world(seats, [...rows, span("t1", 29, "sync.websocket.authenticated")])).findings.find((finding) => finding.kind === "sync_join_loop");
  assert.match(withFacts?.experience ?? "", /while 2 other seats of the Episode went live in Sync around then/u, "a live fact counts as live once, beside its span");
});

test("an authenticated span is evidence a socket reached Sync, not that it went live: admission and recovery come after it", () => {
  const { seats, rows } = lockout();
  const facts = rows.filter((row) => !String(row.attributes.event).startsWith("sync.socket."));
  // The teacher's socket authenticated and Sync closed it before admission finished; the failed seat a2 also authenticated and closed.
  const traced = [
    ...facts,
    span("t1", 29, "sync.websocket.authenticated"),
    span("t1", 28.9, "sync.websocket.closed", { reason: "dependency_unavailable", phase: "awaiting_attachment" }),
    span("a2", 26.45, "sync.websocket.authenticated"),
    span("a2", 26.4, "sync.websocket.closed", { reason: "dependency_unavailable", phase: "awaiting_attachment" }),
  ];
  const sync = syncSockets(engineRows(world(seats, traced)));
  const teacher = sync.sockets.get(engine(world(seats, traced)).seats.find((one) => one.participant === id("t1"))?.hash ?? "");
  assert.deepEqual([teacher?.reached.length, teacher?.live.length], [1, 0]);
  const loop = engine(world(seats, traced)).findings.find((finding) => finding.kind === "sync_join_loop");
  assert.match(loop?.experience ?? "", /Sync logged 1 of these 3 seats \(authenticated 1 time, closed dependency_unavailable in awaiting_attachment x1\), so those upgrades reached Sync; it logged no socket for the other 2, while 1 other seat of the Episode reached Sync around then/u);
  assert.doesNotMatch(loop?.experience ?? "", /went live|cleanly/u, "no socket of the Episode is known to have gone live");
});
