#!/usr/bin/env node
// Decides whether a failed bad-network run failed only in ways a known issue explains. The cross-engine workflow calls it after
// a failed run: a known failure warns with its issue, and anything else fails the job.
//   node scripts/prod-proof/bad-network-known.mjs <out directory> <browser>
import { readFile } from "node:fs/promises";

const FIREFOX = "https://github.com/Q9Labs/chalk/issues/1976";

/** The issues that explain this run's failures, and every failure none explains. */
export function judge({ browser, summary, cards }) {
  if (browser === "firefox") return { known: [FIREFOX], unknown: [] }; // Firefox cannot join at all yet.
  if (summary.harness_failed !== false) return { known: [], unknown: ["the run failed outside its scenarios (setup, a slot or cleanup)"] };
  const unknown = cards.flatMap((card) => card.runs.filter((run) => run.error).map((run) => `${card.scenario} seed ${run.seed}: ${String(run.error?.stack ?? run.error?.message ?? "unknown").split("\n")[0]}`));
  return { known: [], unknown };
}

async function main([directory, browser]) {
  const summary = JSON.parse(await readFile(`${directory}/bad-network-summary.json`, "utf8"));
  const cards = await Promise.all(Object.keys(summary.scenarios).map(async (name) => JSON.parse(await readFile(`${directory}/bad-network-${name}.json`, "utf8"))));
  const { known, unknown } = judge({ browser, summary, cards });
  for (const issue of known) console.log(`::warning title=Bad network in ${browser}::A known failure: ${issue}`);
  for (const failure of unknown) console.log(`::error title=Bad network in ${browser}::${failure}`);
  if (unknown.length || !known.length) process.exitCode = 1;
}

if (import.meta.main) await main(process.argv.slice(2));
