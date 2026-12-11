import assert from "node:assert/strict";
import test from "node:test";
import { judge } from "./bad-network-known.mjs";

const stack = "page.evaluate: SpaceClientError: The media layer could not start\n    at connectionFailure (<anonymous>:38527:12)";
const lostJoin = { seed: 1, error: { stack }, ice: { now: [], unconnected: { connection: "connecting", ice: "checking", pairs: [] } } };
const passed = { seed: 1, join: { ready_ms: 7085 } };
const card = (scenario, ...runs) => ({ scenario, runs });
const clean = { harness_failed: false };
const judged = (cards, { browser = "chromium", summary = clean } = {}) => judge({ browser, summary, cards });

test("a 2G join that gives up fails in Chromium and WebKit, now that #1980 is fixed", () => {
  for (const browser of ["chromium", "webkit"]) {
    assert.deepEqual(judged([card("mix-2g", lostJoin), card("mix-mobile", passed)], { browser }), { known: [], unknown: ["mix-2g seed 1: page.evaluate: SpaceClientError: The media layer could not start"] }, browser);
  }
});

test("a clean run has nothing to excuse or report", () => {
  assert.deepEqual(judged([card("mix-2g", passed)]), { known: [], unknown: [] });
});

test("a failure outside the scenarios, or a summary that cannot say, is never excused", () => {
  assert.equal(judged([card("mix-2g", passed)], { summary: { harness_failed: true } }).unknown.length, 1);
  assert.equal(judged([card("mix-2g", passed)], { summary: {} }).unknown.length, 1);
});

test("Firefox's failures are #1976 until it can join through Chalk SFU", () => {
  assert.deepEqual(judged([card("mix-2g", lostJoin)], { browser: "firefox" }), { known: ["https://github.com/Q9Labs/chalk/issues/1976"], unknown: [] });
});
