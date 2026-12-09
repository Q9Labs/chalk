// What a latency run does with its cycles once they are measured: judge them against the budgets, write latency.json and the card,
// and print the table. One run does it for its own cycles; latency-merge.mjs does it for the cycles of several shards.
import { diagnosticsFileName, diagnosticsMarkdown } from "../../features/scorecard/diagnostics.mjs";
import { planeLimits, readBudgets } from "../../features/scorecard/budgets.mjs";
import { budgetFailures, budgetWarnings, summarize } from "./latency-stats.mjs";
import { diagnosticsFile, scorecard } from "./latency-card.mjs";
import { diagnosticsOf } from "./latency-stages.mjs";
import { command, mediaPlane as plane, save } from "./runtime.mjs";

async function conclude(report, { samples, smoke }) {
  const { budgets } = await readBudgets();
  const kept = report.cycles.filter((outcome) => !outcome.dropped);
  const summary = summarize(kept.map((outcome) => outcome.sample));
  // Smoke runs still verify metric coverage, but shared runner speed is not a release signal.
  const limits = planeLimits(budgets, plane);
  const appliedLimits = smoke ? Object.fromEntries(Object.entries(limits).map(([metric, limit]) => [metric, { ...limit, warnOnly: true }])) : limits;
  const failures = budgetFailures(summary, appliedLimits, samples);
  const warnings = budgetWarnings(summary, appliedLimits);
  if (kept.length < samples) failures.unshift(`${kept.length} of ${samples} cycles kept`);
  return { kept: kept.length, dropped: report.cycles.length - kept.length, summary, failures, warnings };
}

function table(summary) {
  const rows = Object.entries(summary).map(([metric, { p50, p95, n, timeouts }]) => `| ${metric} | ${p50} / ${p95} (n=${n}${timeouts ? `, ${timeouts} timed out` : ""}) |`);
  return [`| metric | ${plane} p50 / p95 ms |`, "| --- | --- |", ...rows].join("\n");
}

// finish judges the report, saves it with the card and the diagnostics sidecar in directory, and prints the table. It sets the exit code.
export async function finish(report, settings, { runId, directory }) {
  const result = await conclude(report, settings);
  report.planes = { [plane]: result }; // Keep the report shape for existing scorecard readers.
  report.result = !report.error && !report.cleanupError && !result.failures.length ? "passed" : "failed";
  await save(`${directory}/latency.json`, report);
  const browser = (report.cycles.find((cycle) => cycle.browser)?.browser ?? "unknown").replace(/^chromium/, settings.headed ? "chromium-headed" : "chromium-headless");
  const commit = (await command("git", ["rev-parse", "HEAD"])).trim();
  const client = { kind: "browser", browser, region: settings.scorecard.region, size: settings.scorecard.size };
  const identity = { id: runId, commit, tier: settings.scorecard.tier, environment: settings.scorecard.environment, startedAt: report.startedAt, client };
  await save(`${directory}/scorecard-${plane}.json`, scorecard(report, plane, identity));
  const diagnostics = diagnosticsFile(report, plane);
  if (diagnostics) await save(`${directory}/${diagnosticsFileName(plane)}`, diagnostics);
  console.log(table(result.summary));
  const summary = diagnosticsOf(report.cycles.filter((cycle) => !cycle.dropped));
  if (summary) console.log(`\n${plane}\n${diagnosticsMarkdown(summary)}`);
  for (const failure of result.failures) console.log(`${plane}: ${failure}`);
  for (const warning of result.warnings) console.log(`${plane}: warning, ${warning}`);
  console.log(`Private evidence: ${directory}`);
  if (report.result !== "passed") process.exitCode = 1;
}
