// @ts-check
// Someone who sits in several calls at once: their own faults stay visible, and the sweep's counts leave them out. Every id is made up.
import assert from "node:assert/strict";
import test from "node:test";
import { run } from "../diagnose.mjs";
import { episodeRows, serverRows, sweepStores, telemetryRow } from "./sweep-fixture.mjs";

const TENANT = "5e000000-0000-4000-8000-000000000001";
const NOW = Date.parse("2026-12-07T15:00:00Z");
const at = (/** @type {number} */ minutes) => new Date(NOW - minutes * 60_000).toISOString();
const id = (/** @type {string} */ tail) => `5e000000-0000-4000-8000-${tail.padStart(12, "0")}`;
const STATS = { type: "call_stats", window_ms: 10_000, send_bitrate_kbps: 30, recv_bitrate_kbps: 30, available_incoming_kbps: 5000, client_os: "windows", rtt_ms: 60 };
const OBSERVER = { metadata: { principal: "user:observer" } };

/**
 * Call `n`: a student of its own and the school's observer, who both joined `from` minutes ago. `stuck` names the seat that could not
 * hear someone, a broken finding.
 * @param {number} n @param {{ from?: number, to?: number, stuck?: "observer" | "student" }} [options]
 */
function lesson(n, { from = 28, to = 5, stuck } = {}) {
  const seats = { observer: id(`a${n}`), student: id(`b${n}`) };
  const times = { created_at: at(from), joined_at: at(from), left_at: at(to), left_reason: "left" };
  return [
    ...episodeRows({
      id: id(`e${n}`),
      tenant: TENANT,
      tenant_name: "Customer",
      created_at: at(from + 1),
      ended_at: at(to - 1),
      end_reason: "linger_expired",
      seats: [
        { participant: seats.observer, name: "Observer", role: "owner", ...OBSERVER, ...times },
        { participant: seats.student, name: `Student ${n}`, metadata: { principal: `student:${n}` }, ...times },
      ],
    }),
    ...serverRows(id(`e${n}`), TENANT, at(from - 1)),
    ...Object.values(seats).map((participant) => telemetryRow({ episode: id(`e${n}`), tenant: TENANT, participant, at: at(from - 2), connection_id: `conn-${participant.slice(-4)}`, elapsed_ms: 120_000, ...STATS })),
    ...(stuck ? [telemetryRow({ episode: id(`e${n}`), tenant: TENANT, participant: seats[stuck], at: at(from - 5), type: "audio_receive_stuck", source: "microphone", receive_state: "announced", duration_ms: 20_000 })] : []),
  ];
}

/** @param {Record<string, any>[]} rows */
const sweep = async (rows) => (await run(["sweep", "--live", "--since", "2h"], { stores: sweepStores(rows), now: NOW })).out.split("\n");
const outcomeLine = (/** @type {string[]} */ lines, /** @type {number} */ n) => lines.find((line) => line.startsWith(`episode ${id(`e${n}`)}`)) ?? "";

test("a watcher's own faults mark no call broken in the counts, and each call still says them", async () => {
  const lines = await sweep([...lesson(1, { stuck: "observer" }), ...lesson(2, { stuck: "observer" }), ...lesson(3, { stuck: "student" }), ...lesson(4)]);
  assert.match(lines[0], / episodes=4 broken=1 degraded=0 unknown=0 clean=3 /u);
  assert.equal(lines[2], 'watcher "Observer" calls=4 at_once=4');
  assert.match(lines[3], /^note: .*; 2 of these calls look worse with them/u);
  assert.match(outcomeLine(lines, 1), / outcome=broken without_watchers=clean /u);
  assert.match(outcomeLine(lines, 3), / outcome=broken tenant=/u);
  assert.equal(lines.filter((line) => line.startsWith("  broken audio_stuck")).length, 3);
  assert.ok(lines.indexOf(outcomeLine(lines, 3)) < lines.indexOf(outcomeLine(lines, 1)), "a call broken for its own people comes first");
});

test("someone in two calls at once, or in many one after another, takes part in them", async () => {
  const two = await sweep([...lesson(1, { stuck: "observer" }), ...lesson(2)]);
  const row = await sweep([1, 2, 3, 4].flatMap((n) => lesson(n, { from: n * 25, to: n * 25 - 20, stuck: "observer" })));
  for (const [lines, broken] of /** @type {[string[], number][]} */ ([
    [two, 1],
    [row, 4],
  ])) {
    assert.match(lines[0], new RegExp(` broken=${broken} `, "u"));
    assert.ok(!lines.some((line) => line.startsWith("watcher ") || line.includes("without_watchers=")));
  }
});

test("the same fault of one person again and again is one line with its count", async () => {
  const marks = [25, 23, 21, 19, 17].map((minute) => telemetryRow({ episode: id("e1"), tenant: TENANT, participant: id("b1"), at: at(minute), type: "annotation_failed", annotation_failure: "unavailable", annotation_command: "add", annotation_surface: "screen" }));
  const { episodes } = JSON.parse((await run(["sweep", "--live", "--json"], { stores: sweepStores([...lesson(1), ...marks]), now: NOW })).out);
  const same = episodes[0].findings.filter((/** @type {{ code: string }} */ one) => one.code === "annotation_failed");
  const printed = (await sweep([...lesson(1), ...marks])).filter((line) => line.startsWith("  degraded annotation_failed"));
  assert.equal(same.length, 5);
  assert.equal(printed.length, 1);
  assert.match(printed[0], / x5 until=2026-12-07T14:43Z /u);
});

test("two people with one name keep their own lines", async () => {
  const mark = (/** @type {string} */ participant, /** @type {number} */ minute) =>
    telemetryRow({ episode: id("e1"), tenant: TENANT, participant: id(participant), at: at(minute), type: "annotation_failed", annotation_failure: "unavailable", annotation_command: "add", annotation_surface: "screen" });
  const call = lesson(1).map((row) => (row.name === undefined ? row : { ...row, name: "Student" }));
  const printed = (await sweep([...call, ...[25, 23].flatMap((minute) => [mark("a1", minute), mark("b1", minute)])])).filter((line) => line.startsWith("  degraded annotation_failed"));
  assert.equal(printed.length, 4, "two each is not one person four times");
});
