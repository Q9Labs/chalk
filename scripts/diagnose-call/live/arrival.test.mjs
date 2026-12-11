// @ts-check
// A person whose browser never arrived, and one stuck rejoining with the microphone blocked, through the sweep as it runs live.
// Every id and name is made up.
import assert from "node:assert/strict";
import test from "node:test";
import { run } from "../diagnose.mjs";
import { episodeRows, sweepStores, telemetryRow } from "./sweep-fixture.mjs";

/** @typedef {import("./sweep-fixture.mjs").FixtureSeat} SweepSeat */
/** @typedef {Record<string, any>[]} SweepRead */

const TENANT = "5f000000-0000-4000-8000-000000000001";
const id = (/** @type {string} */ tail) => `5f000000-0000-4000-8000-${tail.padStart(12, "0")}`;
const NOW = Date.parse("2026-12-07T15:00:00Z");
const at = (/** @type {number} */ minutes) => new Date(NOW - minutes * 60_000).toISOString();
/** @param {string} participant @param {Partial<SweepSeat>} [extra] @returns {SweepSeat} */
const seat = (participant, extra = {}) => ({ participant, name: "Student", role: "participant", metadata: { principal: "student:s1" }, identity: null, account: null, created_at: at(28), joined_at: null, left_at: null, left_reason: null, ...extra });
/** @param {SweepSeat[]} seats @param {SweepRead} [telemetry] @param {string} [created] @returns {SweepRead} */
const read = (seats, telemetry = [], created = at(29)) => [...episodeRows({ id: id("e1"), tenant: TENANT, tenant_name: "Customer", created_at: created, seats }), ...telemetry];
/** A seat's browser sent telemetry, `mic_denied` of it microphone denials. @param {string} participant @param {number} mic_denied @returns {SweepRead} */
const sent = (participant, mic_denied) => {
  const row = (/** @type {string} */ type, /** @type {Record<string, unknown>} */ fields = {}) => telemetryRow({ episode: id("e1"), tenant: TENANT, participant, at: at(27), type, ...fields });
  return [row("state_changed", { state: "joining" }), ...Array.from({ length: mic_denied }, () => row("device_failed", { state: "joining", device_kind: "microphone", permission_state: "denied" }))];
};

/** @param {SweepRead} world @param {string[]} [argv] */
async function sweep(world, argv = []) {
  const result = await run(["sweep", "--live", "--json", ...argv], { stores: sweepStores(world), now: NOW });
  return JSON.parse(result.out).episodes[0];
}

test("a seat the Tenant's server made that no browser ever sent telemetry for is never_arrived, but not while it is still young", async () => {
  const judged = await sweep(read([seat(id("a1"))]));
  assert.equal(judged.outcome, "degraded");
  assert.deepEqual(
    judged.findings.map((/** @type {{ code: string }} */ f) => f.code),
    ["never_arrived"],
  );
  assert.deepEqual((await sweep(read([seat(id("a1"), { created_at: at(1) })]))).findings, [], "a seat made a minute ago may still be loading");
  assert.equal((await sweep(read([seat(id("a1"))], sent(id("a1"), 0)))).findings.length, 0, "a browser that sent anything arrived");
});

test("never_arrived stays silent when the window may have missed the browser's telemetry", async () => {
  const older = read([seat(id("a1"), { created_at: at(400) })], [], at(401));
  assert.notEqual((await sweep(older)).outcome, "degraded", "the seat was made before the sweep's read, so its browser may have sent telemetry before it");
  const early = await sweep(read([seat(id("a1"))]), ["--from", at(30), "--to", at(10)]);
  assert.notEqual(early.outcome, "degraded", "the Episode is still open, so the browser may have sent telemetry after the window");
});

test("two or more denied seats a person gave up quickly for another seat are a mic_denied_loop; a denied seat that stayed is not", async () => {
  const seats = [seat(id("a1"), { joined_at: at(28), left_at: at(26) }), seat(id("a2"), { created_at: at(25), joined_at: at(25), left_at: at(23) }), seat(id("a3"), { created_at: at(22), joined_at: at(22) })];
  const loop = await sweep(read(seats, [...sent(id("a1"), 1), ...sent(id("a2"), 2), ...sent(id("a3"), 1)]));
  assert.equal(loop.outcome, "broken");
  const finding = loop.findings.find((/** @type {{ code: string }} */ f) => f.code === "mic_denied_loop");
  assert.match(finding?.detail ?? "", /^2 seats in a row reported the microphone permission denied and were replaced within 5 min/u, "the last seat, still in the call, is not part of the loop");
  const once = await sweep(read(seats, [...sent(id("a1"), 1), ...sent(id("a2"), 0), ...sent(id("a3"), 0)]));
  assert.ok(!once.findings.some((/** @type {{ code: string }} */ f) => f.code === "mic_denied_loop"));
  // A host's observer account: the microphone is always denied, but each seat stays for most of an hour.
  const stayed = [seat(id("a1"), { joined_at: at(28), left_at: at(10) }), seat(id("a2"), { created_at: at(9), joined_at: at(9) })];
  const observer = await sweep(read(stayed, [...sent(id("a1"), 1), ...sent(id("a2"), 1)]));
  assert.ok(!observer.findings.some((/** @type {{ code: string }} */ f) => f.code === "mic_denied_loop"));
});

test("denials split by a working seat, or by a long gap before the person came back, are not one mic_denied_loop", async () => {
  const quick = (/** @type {string} */ tail, /** @type {number} */ made) => seat(id(tail), { created_at: at(made), joined_at: at(made), left_at: at(made - 1) });
  const noLoop = async (/** @type {SweepSeat[]} */ seats, /** @type {number[]} */ denied) => {
    const judged = await sweep(
      read(
        seats,
        seats.flatMap((one, index) => sent(one.participant, denied[index])),
      ),
    );
    return !judged.findings.some((/** @type {{ code: string }} */ f) => f.code === "mic_denied_loop");
  };
  assert.ok(await noLoop([quick("a1", 28), quick("a2", 26), quick("a3", 24), quick("a4", 22)], [1, 0, 1, 1]), "the working seat a2 splits the denials; a4 has no seat after it");
  assert.ok(await noLoop([quick("a1", 28), quick("a2", 18), quick("a3", 8)], [1, 1, 1]), "each return came 9 min after the last seat left");
});

test("seats of one person open at once on several devices or tabs are not a mic_denied_loop: none replaced an ended seat", async () => {
  const overlapping = [28, 27, 26].map((made, index) => seat(id(`b${index}`), { created_at: at(made), joined_at: at(made), left_at: at(24) }));
  const judged = await sweep(
    read(
      overlapping,
      overlapping.flatMap((one) => sent(one.participant, 1)),
    ),
  );
  assert.ok(!judged.findings.some((/** @type {{ code: string }} */ f) => f.code === "mic_denied_loop"), JSON.stringify(judged.findings));
});
