#!/usr/bin/env node
// Decides whether a failed bad-network run failed only in ways a known issue explains. The cross-engine workflow calls it after
// a failed run: a known failure warns with its issue, and anything else fails the job.
//   node scripts/prod-proof/bad-network-known.mjs <out directory> <browser> <event>
import { readFile } from "node:fs/promises";

const FIREFOX = "https://github.com/Q9Labs/chalk/issues/1976";
const CHROMIUM_2G = "https://github.com/Q9Labs/chalk/issues/1980";

/** #1980's signature: the join gave up at "The media layer could not start" while no ICE check to the SFU had been answered. */
export function unansweredJoin(run) {
  const pairs = run.ice?.unconnected?.pairs ?? [];
  return [String(run.error?.stack ?? "").includes("The media layer could not start"), !run.ice?.now?.length, pairs.length > 0, pairs.every((pair) => pair.answered === 0)].every(Boolean);
}

/** The issues that explain this run's failures, and every failure none explains. */
export function judge({ browser, event, summary, cards }) {
  if (browser === "firefox") return { known: [FIREFOX], unknown: [] }; // Firefox cannot join at all yet.
  if (summary.harness_failed !== false) return { known: [], unknown: ["the run failed outside its scenarios (setup, a slot or cleanup)"] };
  const known = new Set();
  const unknown = [];
  for (const card of cards) {
    for (const run of card.runs.filter((candidate) => candidate.error)) {
      const explained = [browser === "chromium", event === "pull_request", card.scenario === "mix-2g", unansweredJoin(run)].every(Boolean);
      if (explained) known.add(CHROMIUM_2G);
      else unknown.push(`${card.scenario} seed ${run.seed}: ${String(run.error?.stack ?? run.error?.message ?? "unknown").split("\n")[0]}`);
    }
  }
  return { known: [...known], unknown };
}

async function main([directory, browser, event]) {
  const summary = JSON.parse(await readFile(`${directory}/bad-network-summary.json`, "utf8"));
  const cards = await Promise.all(Object.keys(summary.scenarios).map(async (name) => JSON.parse(await readFile(`${directory}/bad-network-${name}.json`, "utf8"))));
  const { known, unknown } = judge({ browser, event, summary, cards });
  for (const issue of known) console.log(`::warning title=Bad network in ${browser}::A known failure: ${issue}`);
  for (const failure of unknown) console.log(`::error title=Bad network in ${browser}::${failure}`);
  if (unknown.length || !known.length) process.exitCode = 1;
}

if (import.meta.main) await main(process.argv.slice(2));
