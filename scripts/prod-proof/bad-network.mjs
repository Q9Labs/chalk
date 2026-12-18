#!/usr/bin/env node
// How a call holds up on a bad network, measured from two real SDK clients in one browser engine through the real Chalk SFU.
//
//   scripts/prod-proof/bad-network-host --scenarios all            # on a fresh Linux machine: boots the stack, then runs this
//   scripts/prod-proof/bad-network-host --scenarios mix --parallel 4   # the short suite: four 20 s mixes side by side
//   node scripts/prod-proof/bad-network.mjs --scenarios loss-10,burst --repeat 3 --host-ip <the address the SFU announces>
//   scripts/prod-proof/bad-network-host --scenarios mix --browser firefox   # both guests in Firefox (or webkit); default chromium
//
// Each run of a scenario is one Episode with two guests that publish a tone and the SDK's own camera layers. Guest 1 is on the
// host's network. Guest 2's browser runs in netlab.py's namespace, whose link the scenario shapes both ways (bad-network-scenarios.mjs),
// so "down" is what guest 2 hears and sees from guest 1 over the bad link and "up" is what guest 1 gets from guest 2. Both pages sample
// getStats every 100 ms (recovery-sampler.mjs), and bad-network-analysis.mjs scores the samples.
//
// Output in .private/prod-proof/<run>/: bad-network-<scenario>.json per scenario (every repetition, with netlab's packet counts that
// prove the shape held) and bad-network-summary.json; the summary is printed too. Repetition n uses loss seed n, so two builds
// compared at the same --repeat see the same loss pattern. The exit code is non-zero when a run fails, never because a number is bad:
// this measures, and the callers (CI, lanes) decide what is acceptable.
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { check, errorEvidence, loadConfig, publicFailure, save } from "./runtime.mjs";
import { cleanupRun, disposeResource, startRun, sweptRun } from "./cleanup.mjs";
import { launchGuests } from "./media.mjs";
import { createSpace, episodeEnd, prepareIntegration } from "./proofs.mjs";
import { startTrackedEpisode } from "./tracked-episode.mjs";
import { installLatencyProbe } from "./latency-probe.mjs";
import { iceReport, installIceProbe, installRecoverySampler } from "./recovery-sampler.mjs";
import { startNetlab } from "./netlab.mjs";
import { SCENARIOS, pickScenarios } from "./bad-network-scenarios.mjs";
import { directionCard, joinTimes } from "./bad-network-analysis.mjs";
import { joinStages } from "./latency-stages.mjs";
import { summarize } from "./bad-network-summary.mjs";
import { ENGINES } from "./browser-engines.mjs";

const clock = () => performance.timeOrigin + performance.now();
const readyTimeoutMs = 60_000;

function options() {
  const { values } = parseArgs({
    options: {
      scenarios: { type: "string", default: "all" },
      repeat: { type: "string", default: "1" },
      "host-ip": { type: "string" },
      parallel: { type: "string", default: "1" },
      browser: { type: "string", default: "chromium" },
    },
  });
  const parallel = Number(values.parallel);
  check(Number.isInteger(parallel) && parallel >= 1 && parallel <= 10, "--parallel must be a whole number from 1 to 10 (one netlab each)", "configuration");
  const repeat = Number(values.repeat);
  check(Number.isInteger(repeat) && repeat >= 1 && repeat <= 10, "--repeat must be a whole number from 1 to 10", "configuration");
  check(values["host-ip"], "--host-ip must name the address the Chalk SFU announces (bad-network-host passes it)", "configuration");
  check(ENGINES.includes(values.browser), `--browser must be one of ${ENGINES.join(", ")}`, "configuration");
  return { names: pickScenarios(values.scenarios), repeat, parallel, hostIp: values["host-ip"], browser: values.browser };
}

/** Joins and waits until the page is live. A failed join keeps the page's ICE state, which says why media found no path. */
async function joinAndWait(page, join, label) {
  const id = randomUUID();
  await page.evaluate((watch) => window.proofLatency.arm(watch.id, [{ name: "ready", kind: "ready" }], watch.timeoutMs), { id, timeoutMs: readyTimeoutMs });
  try {
    const { at } = await page.evaluate((step) => window.proofLatency.act("join", step), join);
    const [seen] = await page.evaluate((watch) => window.proofLatency.result(watch), id);
    check(seen.at !== null, `${label} was not live ${readyTimeoutMs / 1000} s after join`, "bad-network");
    return { at, readyAt: seen.at };
  } catch (error) {
    error.ice = await page.evaluate(iceReport).catch(() => null);
    throw error;
  }
}

/** netlab's counters from one reading to a later one, per uplink and direction. */
function countsBetween(before, after) {
  const minus = (later, earlier = {}) => Object.fromEntries(Object.entries(later).map(([key, count]) => [key, count - (earlier[key] ?? 0)]));
  return Object.fromEntries(Object.entries(after).map(([uplink, sides]) => [uplink, { up: minus(sides.up, before[uplink]?.up), down: minus(sides.down, before[uplink]?.down) }]));
}

/** One Episode under one scenario. Returns the scorecard of this repetition. */
async function scenarioRun(parent, origin, settings, name, seed, slot) {
  const scenario = SCENARIOS[name];
  // This repetition's browsers and namespace are its own and go away with it, so runs side by side never share a resource.
  const run = { ...parent, resources: [] };
  let ending;
  const cleanUp = async () => {
    await ending?.end().catch((error) => console.warn(`end Episode: ${error instanceof Error ? error.message : String(error)}`));
    const failures = [];
    for (const resource of run.resources.reverse()) failures.push(...(await disposeResource(run, resource, 15_000)));
    return failures;
  };
  let card;
  try {
    const lab = await startNetlab(run, { hostIp: settings.hostIp, seed, lab: slot, engine: settings.browser });
    // Its own Space, never the stack's pinned one: a Space runs one Episode at a time, and runs side by side each need one.
    const space = await createSpace(run, undefined, { reuse: false });
    const { path, episode } = await startTrackedEpisode(run, space);
    ending = episodeEnd(run, `${path}/${episode.id}`);
    const guests = await launchGuests(run, space, episode, null, origin, true, 2, { deferJoin: true, encodings: "product", trace: true, pageProbe: installIceProbe, executablePaths: { 1: lab.launcher }, engine: settings.browser });
    const { pages } = guests;
    for (const page of pages) {
      await page.evaluate(installLatencyProbe);
      await page.evaluate(installRecoverySampler);
    }
    const join = (guest) => ({ slug: space.slug, api: run.config.api_url, name: `Proof guest ${guest + 1}` });
    await joinAndWait(pages[0], join(0), "guest 1");
    if (scenario.kind === "steady") await lab.shape(scenario.profile);
    const second = await joinAndWait(pages[1], join(1), `guest 2 under ${name}`);
    // The latency kit's split of guest 2's join (Sync, SFU signalling, ICE), read from its wire trace.
    const stages = joinStages({ t0: second.at, events: await pages[1].evaluate((from) => window.proofTrace.take(from), second.at - 60_000) });

    let faultStart;
    let atStart;
    if (scenario.kind === "steady") {
      // The scored window starts a second into the call, so the join itself is not a gap; joinTimes covers the join.
      await sleep(1000);
      atStart = await lab.stats();
      faultStart = clock();
    } else {
      await sleep(scenario.settleS * 1000);
      atStart = await lab.stats();
      faultStart = clock();
      for (const [atS, step] of scenario.steps) {
        await sleep(Math.max(0, faultStart + atS * 1000 - clock()));
        if (step.profile) await lab.shape(step.profile);
        if (step.switch) await lab.switchNetwork();
      }
    }
    await sleep(Math.max(0, faultStart + scenario.holdS * 1000 - clock()));
    const atEnd = await lab.stats();
    await lab.shape({});
    const faultEnd = clock();
    await sleep(scenario.watchS * 1000);
    const watchEnd = clock();
    const netlab = { during: countsBetween(atStart, atEnd), total: await lab.stats() };
    const [up, down] = await Promise.all(pages.map((page) => page.evaluate(() => window.proofSampler.take())));
    const ice = await pages[1].evaluate(iceReport);
    const window_ = { faultStart, faultEnd, watchEnd };
    card = {
      seed,
      join: { ready_ms: Math.round(second.readyAt - second.at), ...joinTimes(down, second.at, watchEnd), stages },
      down: directionCard(down, window_),
      up: directionCard(up, window_),
      // Guest 2's nominated pair at the end: which path its media took (udp-blocked must show tcp).
      path: ice.now.map((peer) => peer.pairs.find((pair) => pair.nominated)?.local ?? null),
      netlab,
    };
  } catch (error) {
    // The failed call is the finding; a cleanup that also failed must not hide it.
    for (const failure of await cleanUp()) console.warn(`cleanup after ${name}: ${failure instanceof Error ? failure.message : String(failure)}`);
    throw error;
  }
  const failures = await cleanUp();
  if (failures.length) throw new AggregateError(failures, `cleanup after ${name} failed`);
  return card;
}

async function main() {
  const settings = options();
  const { runId, directory } = await startRun();
  const cards = {};
  let run;
  let failed = false;
  let harnessFailed = false; // a failure outside every scenario's own runs: setup, a slot, or cleanup
  try {
    const config = await loadConfig({ capabilities: false }); // Readiness tells cleanup whether the stack has Transcription.
    run = await sweptRun(config, directory, runId);
    const receiver = await prepareIntegration(run, false);
    const jobs = [];
    const writes = {};
    for (const name of settings.names) {
      const { profile, steps, about, kind } = SCENARIOS[name];
      cards[name] = { scenario: name, browser: settings.browser, about, kind, profile: profile ?? steps, runs: [] };
      for (let seed = 1; seed <= settings.repeat; seed++) jobs.push({ name, seed });
    }
    // --parallel slots take jobs in order; each slot is one netlab (its own namespace and addresses) on the one shared stack.
    const slot = async (index) => {
      for (let job = jobs.shift(); job; job = jobs.shift()) {
        const { name, seed } = job;
        try {
          cards[name].runs.push(await scenarioRun(run, receiver.origin, settings, name, seed, index));
        } catch (error) {
          failed = true;
          cards[name].runs.push({ seed, error: errorEvidence(error), ice: error?.ice ?? null });
          publicFailure(`bad-network ${name}`, error);
        }
        cards[name].runs.sort((left, right) => left.seed - right.seed);
        // Slots finishing the same scenario write its file one after another, each with the card as it stands then.
        writes[name] = (writes[name] ?? Promise.resolve()).then(() => save(`${directory}/bad-network-${name}.json`, cards[name]));
        await writes[name];
      }
    };
    await Promise.all(Array.from({ length: settings.parallel }, (_, index) => slot(index)));
  } catch (error) {
    failed = harnessFailed = true;
    publicFailure("bad-network", error);
  } finally {
    if (run) await cleanupRun(run).catch((error) => ((failed = harnessFailed = true), publicFailure("bad-network cleanup", error)));
  }
  const summary = { browser: settings.browser, harness_failed: harnessFailed, scenarios: summarize(Object.values(cards)) };
  await save(`${directory}/bad-network-summary.json`, summary);
  console.log(JSON.stringify(summary, null, 1));
  console.log(`Private evidence: ${directory}`);
  if (failed) process.exitCode = 1;
}

await main();
