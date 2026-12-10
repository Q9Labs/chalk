import assert from "node:assert/strict";
import test from "node:test";
import { judge, unansweredJoin } from "./bad-network-known.mjs";

const UNANSWERED_2G = "https://github.com/Q9Labs/chalk/issues/1980";
// The failed run recorded on a GitHub runner (run 48477503198), trimmed to what the classifier reads.
const unanswered = {
  seed: 1,
  error: { stack: "page.evaluate: SpaceClientError: The media layer could not start\n    at connectionFailure (<anonymous>:38527:12)" },
  ice: {
    now: [],
    unconnected: {
      connection: "connecting",
      ice: "checking",
      pairs: [
        { state: "in-progress", local: "udp/host 10.201.1.2:41396", remote: "udp/host 10.1.0.62:50000", sent: 7, answered: 0 },
        { state: "waiting", local: "tcp/host/active 10.201.1.2:9", remote: "tcp/host/passive 10.1.0.62:50000", sent: 0, answered: 0 },
      ],
    },
  },
};
const crash = { seed: 1, error: { stack: "page.evaluate: Target page, context or browser has been closed" }, ice: null };
const passed = { seed: 1, join: { ready_ms: 7085 } };
const card = (scenario, ...runs) => ({ scenario, runs });
const clean = { harness_failed: false };
const chromium = (cards, event = "pull_request", summary = clean) => judge({ browser: "chromium", event, summary, cards });

test("a pull request's 2G join that no ICE answer reached is #1980 in Chromium and WebKit, and nothing else is", () => {
  assert.deepEqual(chromium([card("mix-2g", unanswered), card("mix-mobile", passed)]), { known: [UNANSWERED_2G], unknown: [] });
  const webkit = { ...unanswered, ice: { now: [], unconnected: { pairs: [{ local: "udp/host null:46790", remote: "udp/host null:50000", sent: 3, answered: 0 }] } } };
  assert.deepEqual(judge({ browser: "webkit", event: "pull_request", summary: clean, cards: [card("mix-2g", webkit)] }), { known: [UNANSWERED_2G], unknown: [] });
});

test("any other failure in the 2G mix still fails", () => {
  assert.deepEqual(chromium([card("mix-2g", crash)]).unknown, ["mix-2g seed 1: page.evaluate: Target page, context or browser has been closed"]);
  const answered = structuredClone(unanswered);
  answered.ice.unconnected.pairs[0].answered = 2;
  assert.equal(unansweredJoin(answered), false);
  assert.equal(chromium([card("mix-2g", answered)]).unknown.length, 1);
  assert.equal(chromium([card("mix-2g", { ...unanswered, ice: null })]).unknown.length, 1);
});

test("the same signature in another mix or after a cut still fails", () => {
  assert.equal(chromium([card("mix-2g", unanswered), card("mix-roam", unanswered)]).unknown.length, 1);
  assert.equal(chromium([card("mix-2g", unanswered)], "workflow_run").unknown.length, 1);
});

test("a failure outside the scenarios, or a summary that cannot say, is never excused", () => {
  assert.equal(chromium([card("mix-2g", unanswered)], "pull_request", { harness_failed: true }).unknown.length, 1);
  assert.equal(chromium([card("mix-2g", unanswered)], "pull_request", {}).unknown.length, 1);
});

test("Firefox's failures are #1976 until it can join through Chalk SFU", () => {
  assert.deepEqual(judge({ browser: "firefox", event: "pull_request", summary: clean, cards: [card("mix-2g", crash)] }), { known: ["https://github.com/Q9Labs/chalk/issues/1976"], unknown: [] });
});
