import assert from "node:assert/strict";
import test from "node:test";
import { MIN_SCORED_MS, directionCard, joinTimes, windowStats } from "./bad-network-analysis.mjs";
import { summarize } from "./bad-network-summary.mjs";
import { MIXES, SCENARIOS, pickScenarios } from "./bad-network-scenarios.mjs";

// A receiver sampled every 100 ms from t=0 to t=60000. A sample reports the 100 ms that end at its t, and each plays 4800 samples
// (48 kHz). `concealed` lists (from, to] ranges where every sample is made up, `silent` and `quiet` ranges with no audio packet or
// video frame, and `low` ranges on the low layer.
function call({ concealed = [], silent = [], quiet = [], low = [], joinedAt = 0, restartsAt = [] } = {}) {
  const inside = (ranges, t) => ranges.some(([from, to]) => t > from && t <= to);
  return Array.from({ length: 600 }, (_, index) => {
    const t = index * 100;
    const joined = t >= joinedAt;
    const video = joined && !inside(quiet, t);
    return {
      t,
      fa: joined && !inside(silent, t),
      fv: video,
      status: "live",
      a: joined ? [inside(concealed, t) ? 4800 : 0, 4800, 100, inside(concealed, t) && !inside(concealed, t - 100) ? 1 : 0] : [0, 0, 0, 0],
      v: [0, 0],
      h: video ? (inside(low, t) ? 360 : 720) : 0,
      pcs: 1,
      ir: restartsAt.filter((at) => t >= at).length,
    };
  });
}

const window = { faultStart: 20_000, faultEnd: 30_000, watchEnd: 59_000 };

test("a clean call conceals nothing and stays on the top layer", () => {
  const card = directionCard(call(), window);
  assert.equal(card.during.audio.concealed_pct, 0);
  assert.equal(card.during.video.top_layer_pct, 100);
  assert.equal(card.top_layer_back_s, 0);
  assert.equal(card.longest_audio_gap_ms, 100);
  assert.equal(card.ice_restarts, 0);
});

test("concealment is the share of played samples the jitter buffer made up, in the scored window only", () => {
  const stats = windowStats(call({ concealed: [[20_000, 21_000]] }), 20_000, 30_000);
  assert.equal(stats.audio.concealed_pct, 10);
  assert.equal(stats.audio.concealed_ms, 1000);
  assert.equal(stats.audio.concealment_events, 1);
  assert.equal(stats.audio.played_ms, 10_000);
});

test("a 2 s blackout is a 2 s audio gap, and the top layer is timed from when video came back", () => {
  const card = directionCard(call({ silent: [[20_000, 22_000]], quiet: [[20_000, 23_000]], low: [[23_000, 26_000]], restartsAt: [21_000] }), { ...window, faultEnd: 22_000 });
  assert.equal(card.longest_audio_gap_ms, 2100);
  assert.equal(card.audio_back_after_fault_end_s, 0.1);
  assert.equal(card.top_layer_back_s, 4.1);
  assert.equal(card.ice_restarts, 1);
});

test("an instant fault is scored over the minimum window, not an empty one", () => {
  const card = directionCard(call({ concealed: [[20_000, 25_000]] }), { faultStart: 20_000, faultEnd: 20_000, watchEnd: 59_000 });
  assert.equal(card.during.seconds, MIN_SCORED_MS / 1000);
  assert.equal(card.during.audio.concealed_pct, 50);
});

test("video that never comes back has no top-layer time", () => {
  const card = directionCard(call({ quiet: [[20_000, 60_000]] }), window);
  assert.equal(card.top_layer_back_s, null);
  assert.equal(card.video_never_back, true);
});

test("join times run from the join to the first packet, frame and top-layer frame", () => {
  const times = joinTimes(call({ joinedAt: 5000, low: [[4900, 8000]] }), 4500, 59_000);
  assert.deepEqual(times, { first_audio_ms: 500, first_video_ms: 500, top_layer_ms: 3600 });
});

test("the summary takes the median over repetitions, keeps the spread, and counts failures", () => {
  const run = (pct) => ({ join: { first_audio_ms: pct * 100 }, down: { during: { audio: { concealed_pct: pct } } }, netlab: { during: { wifi: { down: { packets: 100, dropped_loss: pct } } } } });
  const summary = summarize([{ scenario: "loss-10", runs: [run(9), run(11), run(10), { seed: 4, error: {} }] }]);
  assert.equal(summary["loss-10"].failed, 1);
  assert.deepEqual(summary["loss-10"].down_concealed_pct, { median: 10, min: 9, max: 11, n: 3 });
  assert.deepEqual(summary["loss-10"].link_down_loss_pct, { median: 10, min: 9, max: 11, n: 3 });
  const even = summarize([{ scenario: "clean", runs: [run(2), run(8)] }]);
  assert.equal(even.clean.down_concealed_pct.median, 5, "an even count averages the two middle readings");
});

test("every scenario is well formed, and an unknown name is refused", () => {
  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    assert.ok(["steady", "event"].includes(scenario.kind), name);
    assert.ok(scenario.about, name);
    if (scenario.kind === "steady") assert.ok(scenario.profile !== undefined, name);
    if (scenario.kind === "event") {
      assert.ok(scenario.settleS > 0 && scenario.steps.length, name);
      assert.ok(
        scenario.steps.every(([atS, step], index) => atS <= scenario.holdS && (step.profile || step.switch) && (index === 0 || atS >= scenario.steps[index - 1][0])),
        `${name}: steps run in order inside the fault window`,
      );
    }
  }
  const burst = SCENARIOS.burst.profile.down.burst;
  assert.ok(Math.abs(burst.p / (burst.p + burst.r) - 0.05) < 1e-9, "bursty loss averages 5%");
  assert.deepEqual(pickScenarios("mix"), MIXES);
  assert.deepEqual(pickScenarios("mix,clean,mix-2g"), [...MIXES, "clean"], "a group expands in a list, and a name is picked once");
  assert.ok(MIXES.length >= 4 && MIXES.every((name) => SCENARIOS[name].holdS <= 25), "the short suite uses windows of at most 25 s");
  assert.deepEqual([...pickScenarios("all"), ...MIXES], Object.keys(SCENARIOS));
  assert.throws(() => pickScenarios("loss-50"), /Unknown scenario loss-50/);
});
