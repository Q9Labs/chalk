// @ts-check
// What separates the bad calls of a sweep from the clean ones. Every call and person here is made up.
import assert from "node:assert/strict";
import test from "node:test";
import { run } from "../diagnose.mjs";
import { outliersOf } from "./outliers.mjs";
import { lessonRows, sweepStores } from "./sweep-fixture.mjs";

/** @typedef {import("./outliers.mjs").ComparedEpisode} ComparedEpisode */
/** @typedef {import("./sweep.mjs").SweepPerson} SweepPerson */

/** @param {Partial<SweepPerson>} [extra] @returns {SweepPerson} */
const person = (extra = {}) => ({ id: "someone", name: "Someone", role: "student", seats: 1, os: "windows", browser: "chrome", country: "PK", ip: "ipv4", silent_ip: [], rtt_p50_ms: 60, rtt_max_ms: 90, tcp_samples: 0, ...extra });
/** One call of one person. @param {string} outcome @param {Partial<SweepPerson>} [who] @param {Partial<ComparedEpisode>} [extra] @returns {ComparedEpisode} */
const call = (outcome, who = {}, extra = {}) => ({ outcome, tenant: "t1", ended_at: "2026-12-07T14:56:00Z", end_reason: "linger_expired", plane: "chalk_sfu", region: "fra", capacity: { node: "sfu-1" }, people: [person(who)], ...extra });
/** @param {number} count @param {() => ComparedEpisode} make */
const times = (count, make) => Array.from({ length: count }, make);
/** @param {readonly ComparedEpisode[]} episodes */
const fieldsOf = (episodes) => outliersOf(episodes)?.fields.map((one) => one.field);

test("calls that fail on iOS while the desktop ones are clean name os, with each side's counts", () => {
  const episodes = [...times(6, () => call("broken", { os: "ios" })), call("degraded"), ...times(3, () => call("clean", { os: "ios" })), ...times(10, () => call("clean"))];
  const found = outliersOf(episodes);
  assert.equal(found?.bad, 7);
  assert.equal(found?.clean, 13);
  assert.deepEqual(
    found?.fields.map((one) => [one.field, one.by, one.shift.toFixed(2), one.bad_total, one.clean_total]),
    [["os", "people", "0.63", 7, 13]],
  );
  assert.deepEqual(
    found?.fields[0].values.map((one) => [one.value, one.shift.toFixed(2), one.bad, one.clean]),
    [
      ["ios", "0.63", 6, 3],
      ["windows", "-0.63", 1, 10],
    ],
  );
});

test("the attribute with the widest shift comes first, for calls and people alike, and at most five are named", () => {
  const bad = { os: "ios", browser: "safari", country: "AE", role: "teacher", rtt_p50_ms: 420, tcp_samples: 3 };
  const episodes = [...times(5, () => call("broken", { os: "ios" }, { capacity: { node: "sfu-2" } })), call("broken", {}, { capacity: { node: "sfu-2" } }), ...times(6, () => call("clean"))];
  assert.deepEqual(fieldsOf(episodes), ["node", "os"], "six of six calls on one node outrank five of six on iOS");
  assert.equal(fieldsOf([...times(6, () => call("broken", bad, { capacity: { node: "sfu-2" } })), ...times(6, () => call("clean"))])?.length, 5);
});

test("a round trip is compared by bucket, split at the healthy limit", () => {
  const episodes = [...times(4, () => call("degraded", { rtt_p50_ms: 301 })), ...times(4, () => call("clean", { rtt_p50_ms: 300 })), call("clean", { rtt_p50_ms: 99 }), call("clean", { rtt_p50_ms: null })];
  const [rtt] = outliersOf(episodes)?.fields ?? [];
  assert.equal(rtt.field, "rtt");
  assert.deepEqual(rtt.values.map((one) => [one.value, one.bad, one.clean]).slice(0, 2), [
    ["over-300ms", 4, 0],
    ["100-300ms", 0, 4],
  ]);
});

test("the same mix on both sides, or a difference two small groups show by chance, names nothing", () => {
  const mixed = (/** @type {string} */ outcome) => [call(outcome, { os: "ios" }), call(outcome, { os: "android" }), call(outcome)];
  assert.deepEqual(fieldsOf([...mixed("broken"), ...mixed("clean"), ...mixed("clean")]), []);
  assert.deepEqual(fieldsOf([call("broken", { os: "ios" }), call("clean")]), [], "one call against one call differs in something every time");
  const tenants = ["a", "b", "c", "d", "e", "f"].map((tenant, index) => call(index < 3 ? "broken" : "clean", {}, { tenant }));
  assert.deepEqual(fieldsOf(tenants), [], "six calls of six Tenants say nothing about any one Tenant");
});

test("there is nothing to compare without a bad call and a clean one; an unknown call is neither", () => {
  assert.equal(outliersOf([]), null);
  assert.equal(outliersOf([call("broken")]), null);
  assert.equal(outliersOf(times(3, () => call("clean"))), null);
  assert.equal(outliersOf([call("broken"), call("degraded"), call("unknown")]), null);
  assert.equal(outliersOf([call("clean"), call("unknown")]), null);
});

test("calls nobody took a seat in are compared by their own attributes only", () => {
  const empty = { people: [] };
  const found = outliersOf([...times(4, () => call("broken", {}, { ...empty, region: "sgp" })), ...times(4, () => call("clean", {}, empty))]);
  assert.deepEqual(
    found?.fields.map((one) => [one.field, one.shift]),
    [["region", 1]],
  );
});

test("equal shifts keep one order whatever order the calls come in, and a person's devices are one value in any order", () => {
  const episodes = [
    ...times(4, () => call("broken", { os: "windows,ios", country: "AE" })),
    ...times(4, () => call("broken", { os: "ios,windows", country: "SA" })),
    ...times(4, () => call("clean", { country: "PK" })),
    ...times(4, () => call("clean", { country: "IN" })),
    ...times(4, () => call("clean", { country: "GB" })),
  ];
  const found = outliersOf(episodes);
  assert.deepEqual(outliersOf(episodes.toReversed()), found);
  assert.deepEqual(
    found?.fields.map((one) => [one.field, one.values.map((value) => value.value)]),
    [
      ["os", ["ios,windows", "windows"]],
      ["country", ["AE", "SA"]],
    ],
  );
});

const NOW = Date.parse("2026-12-07T15:00:00Z");
const [TENANT, OTHER] = ["5e000000-0000-4000-8000-0000000000a1", "5e000000-0000-4000-8000-0000000000a2"];
/** @param {object[]} rows @param {string[]} [argv] */
const sweep = async (rows, argv = []) => (await run(["sweep", "--live", ...argv], { stores: sweepStores(rows), now: NOW })).out;

test("folded synthetic calls are compared only when --tenant opens them, and a one-sided sweep has no outlier lines", async () => {
  const bad = [1, 2, 3].flatMap((n) => lessonRows(n, { now: NOW, tenant: TENANT, os: "ios", failed: true }));
  const rows = [...bad, ...[4, 5, 6].flatMap((n) => lessonRows(n, { now: NOW, tenant: TENANT, tenant_name: "Load test", failed: false }))];
  assert.doesNotMatch(await sweep(rows), /^outlier/mu);
  assert.equal(JSON.parse(await sweep(rows, ["--json"])).outliers, null);
  assert.match(await sweep(rows, ["--tenant", TENANT]), /^outliers bad=3 clean=3 note: .*\noutlier field=os /mu);
});

test("sides that differ in nothing the sweep compares say so in one line", async () => {
  const rows = [1, 2, 3, 4].flatMap((n) => lessonRows(n, { now: NOW, tenant: TENANT, failed: n <= 2 }));
  assert.match(await sweep(rows), /^outliers bad=2 clean=2 none: [^\n]*\nepisode /mu);
});

test("a Tenant name or a role with control characters prints escaped, so it can't fake an outlier line", async () => {
  const forged = "Eve\noutlier field=fake \u001b[2J\u009b";
  const bad = [1, 2, 3].flatMap((n) => lessonRows(n, { now: NOW, tenant: TENANT, tenant_name: forged, role: forged, failed: true }));
  const out = await sweep([...bad, ...[4, 5, 6].flatMap((n) => lessonRows(n, { now: NOW, tenant: OTHER, failed: false }))]);
  assert.match(out, /^outlier field=tenant by=calls shift=1\.00 top="Eve\\noutlier field=fake \\u001b\[2J\\u009b"\(100% bad 3\/3 vs 0% clean 0\/3\),Customer\(/mu);
  assert.match(out, /^outlier field=role by=people shift=1\.00 top="Eve\\noutlier field=fake \\u001b\[2J\\u009b\/collaborator"\(100% bad 6\/6 /mu);
  assert.doesNotMatch(out, /^outlier field=fake/mu);
  assert.doesNotMatch(out, /[\u001b\u009b]/u);
});
