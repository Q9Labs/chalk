#!/usr/bin/env node
// Measures where the Gate's wall-clock time goes, from the workflow runs GitHub keeps.
//
//   ci-timings.mjs [--runs 30] [--event pull_request|merge_group] [--workflow gate.yml] [--json]
//
// For the latest passed runs it prints, per job, the median and 90th percentile of its duration and of the gap before it started
// (queue plus runner start), and, per Gate task, the median and 90th percentile of the time q9gate reports in the job log.
// Medians of these numbers fill `minutes` in scripts/gates/checks.json; run it before and after a CI change to prove the change.
import { execFileSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { percentile } from "../../features/scorecard/stats.mjs";

const argument = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
};

const repository = process.env.GITHUB_REPOSITORY ?? "Q9Labs/chalk";
// Logs keep their color codes unless gh is told to pass them; an older gh has no such flag, so it is asked only for logs and without it on refusal.
const run = (...args) => execFileSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 1 << 28 });
const gh = (path) => run(path);
const ghLog = (path) => {
  try {
    return run("--allow-escape-sequences", path);
  } catch (error) {
    if (!/unknown flag/.test(String(error.stderr ?? error.message))) throw error;
    return run(path);
  }
};
const seconds = (from, to) => (Date.parse(to) - Date.parse(from)) / 1000;

/** The `passed task 123 ms` lines q9gate prints at the end of a job; a skipped task is not a measurement. */
export function taskTimes(log) {
  const times = {};
  // The log line starts with a timestamp, and q9gate colors its status word.
  for (const line of stripVTControlCharacters(log).split("\n")) {
    const match = /(?:^|\s)(passed|failed)\s+([a-z][a-z0-9-]*)\s+(\d+) ms\s*$/.exec(line);
    if (match) times[match[2]] = Number(match[3]) / 1000;
  }
  return times;
}

function summarize(samples) {
  return Object.fromEntries(
    Object.entries(samples)
      .map(([name, values]) => [name, { runs: values.length, median: percentile(values, 0.5), p90: percentile(values, 0.9) }])
      .sort(([, a], [, b]) => (b.median ?? 0) - (a.median ?? 0)),
  );
}

function collect({ runs, event, workflow }) {
  const listed = JSON.parse(gh(`repos/${repository}/actions/workflows/${workflow}/runs?status=success&per_page=${runs}${event ? `&event=${event}` : ""}`)).workflow_runs;
  const jobs = {};
  const gaps = {};
  const tasks = {};
  const wall = [];
  for (const run of listed) {
    wall.push(seconds(run.run_started_at, run.updated_at));
    const runJobs = JSON.parse(gh(`repos/${repository}/actions/runs/${run.id}/jobs?per_page=100`)).jobs.filter((job) => job.conclusion === "success" && job.started_at && job.completed_at);
    for (const job of runJobs) {
      (jobs[job.name] ??= []).push(seconds(job.started_at, job.completed_at));
      (gaps[job.name] ??= []).push(seconds(run.run_started_at, job.started_at));
      if (!/^(Root checks|Root .*)$/.test(job.name) || job.name.endsWith("gate")) continue;
      try {
        for (const [task, time] of Object.entries(taskTimes(ghLog(`repos/${repository}/actions/jobs/${job.id}/logs`)))) (tasks[task] ??= []).push(time);
      } catch {
        // A job whose log has expired still counts as a duration.
      }
    }
  }
  return { runs: listed.length, wall: summarize({ wall }).wall, jobs: summarize(jobs), startDelay: summarize(gaps), tasks: summarize(tasks) };
}

const minutes = (value) => (value === null ? "-" : (value / 60).toFixed(1));

function table(title, rows) {
  const lines = [`\n${title}`, "name | runs | median min | p90 min", "--- | --- | --- | ---"];
  for (const [name, { runs, median, p90 }] of Object.entries(rows)) lines.push(`${name} | ${runs} | ${minutes(median)} | ${minutes(p90)}`);
  return lines.join("\n");
}

if (import.meta.main) {
  const result = collect({ runs: Number(argument("runs", "30")), event: argument("event", ""), workflow: argument("workflow", "gate.yml") });
  if (process.argv.includes("--json")) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`Gate runs measured: ${result.runs}; whole run median ${minutes(result.wall.median)} min, p90 ${minutes(result.wall.p90)} min`);
    console.log(table("Job duration", result.jobs));
    console.log(table("Seconds from run start to job start (queue and runner start), in minutes", result.startDelay));
    console.log(table("Gate task duration (q9gate)", result.tasks));
  }
}
