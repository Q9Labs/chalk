import assert from "node:assert/strict";
import test from "node:test";
import { judge, lostTransportJoin } from "./bad-network-known.mjs";

const LOST_2G = "https://github.com/Q9Labs/chalk/issues/1980";
const stack = "page.evaluate: SpaceClientError: The media layer could not start\n    at connectionFailure (<anonymous>:38527:12)";
const pair = (local, sent, answered, extra = {}) => ({ state: "in-progress", local, remote: `${local.split(" ")[0]} 10.1.0.70:50000`, sent, answered, ...extra });
// Failed 2G joins recorded on GitHub runners, trimmed to what the classifier reads.
const recorded = {
  // Run 48477503198, Chromium: the newest attempt was still checking and no check had an answer.
  chromiumChecking: { seed: 1, error: { stack }, ice: { now: [], unconnected: { connection: "connecting", ice: "checking", pairs: [pair("udp/host 10.201.1.2:41396", 7, 0), pair("tcp/host/active 10.201.1.2:9", 0, 0)] } } },
  // Run 48480851205, WebKit: the same, with WebKit's address-less candidates.
  webkitChecking: { seed: 1, error: { stack }, ice: { now: [], unconnected: { connection: "connecting", ice: "checking", pairs: [pair("udp/host null:46790", 3, 0)] } } },
  // Run 48487410577, Chromium: the transport connected, then lost consent, so 5 of 15 checks had answers.
  chromiumDisconnected: { seed: 1, error: { stack }, ice: { now: [], unconnected: { connection: "disconnected", ice: "disconnected", pairs: [pair("udp/host 10.201.1.2:39322", 15, 5, { nominated: true }), pair("tcp/host/active 10.201.1.2:9", 4, 0)] } } },
};
const crash = { seed: 1, error: { stack: "page.evaluate: Target page, context or browser has been closed" }, ice: null };
const passed = { seed: 1, join: { ready_ms: 7085 } };
const card = (scenario, ...runs) => ({ scenario, runs });
const clean = { harness_failed: false };
const judged = (cards, { browser = "chromium", event = "pull_request", summary = clean } = {}) => judge({ browser, event, summary, cards });

test("every recorded 2G join that lost its transport is #1980 on a pull request, in Chromium and WebKit", () => {
  for (const [name, run] of Object.entries(recorded)) {
    const browser = name.startsWith("webkit") ? "webkit" : "chromium";
    assert.deepEqual(judged([card("mix-2g", run), card("mix-mobile", passed)], { browser }), { known: [LOST_2G], unknown: [] }, name);
  }
});

test("any other failure in the 2G mix still fails", () => {
  assert.deepEqual(judged([card("mix-2g", crash)]).unknown, ["mix-2g seed 1: page.evaluate: Target page, context or browser has been closed"]);
  const connected = { ...recorded.chromiumDisconnected, ice: { ...recorded.chromiumDisconnected.ice, now: [pair("udp/host 10.201.1.2:39322", 15, 15)] } };
  for (const run of [connected, { ...recorded.chromiumChecking, ice: null }, { ...recorded.chromiumChecking, ice: { now: [], unconnected: { ice: "connected", pairs: [] } } }]) {
    assert.equal(lostTransportJoin(run), false);
    assert.equal(judged([card("mix-2g", run)]).unknown.length, 1);
  }
});

test("the same signature in another mix or after a cut still fails", () => {
  assert.equal(judged([card("mix-2g", recorded.chromiumChecking), card("mix-roam", recorded.chromiumChecking)]).unknown.length, 1);
  assert.equal(judged([card("mix-2g", recorded.chromiumDisconnected)], { event: "workflow_run" }).unknown.length, 1);
});

test("a failure outside the scenarios, or a summary that cannot say, is never excused", () => {
  assert.equal(judged([card("mix-2g", recorded.chromiumChecking)], { summary: { harness_failed: true } }).unknown.length, 1);
  assert.equal(judged([card("mix-2g", recorded.chromiumChecking)], { summary: {} }).unknown.length, 1);
});

test("Firefox's failures are #1976 until it can join through Chalk SFU", () => {
  assert.deepEqual(judged([card("mix-2g", crash)], { browser: "firefox" }), { known: ["https://github.com/Q9Labs/chalk/issues/1976"], unknown: [] });
});
