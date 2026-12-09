#!/usr/bin/env node
// The suppression ratchet. Every comment that switches a check off is counted per directory in scripts/gates/ratchets.json
// and may only fall. A suppression also has to say why, and an `ignoreUntil` date that has passed fails.
//
//   suppressions.mjs           fails on a count that rose, a suppression with no reason, or an expired ignoreUntil
//   suppressions.mjs --write   lowers the baseline to the current counts; it refuses to raise any
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repositoryRoot } from "../lib/repository.mjs";

const baselineFile = "scripts/gates/ratchets.json";
export const kinds = ["ast-grep-ignore", "fallow-ignore", "eslint-disable", "oxlint-disable", "credo:disable"];

// A suppression is a comment, so a quoted string that merely names one (a rule's own test, an emitter's template) is not counted.
const comment = new RegExp(`(?:^|\\s)(?://|/\\*|\\{/\\*|#)\\s*(${kinds.join("|")})`);
const posixComment = `(^|[[:space:]])(//|/\\*|\\{/\\*|#)[[:space:]]*(${kinds.join("|")})`;
const reason = /\s--\s+\S/;
// Generated files carry their generator's suppressions; the generator's own template is not a suppression either.
const excluded = [":!*.md", ":!scratchpad", ":!pnpm-lock.yaml", ":!scripts/gates", ":!*generated*", ":!*.gen.ts", ":!tools/contract-fixture-proof"];

function git(root, args) {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
  } catch (error) {
    if (error.status === 1) return "";
    throw error;
  }
}

/** The directory a count belongs to: the first two path segments. */
export function directoryOf(file) {
  const parts = file.split("/");
  return parts.slice(0, Math.min(2, parts.length - 1) || 1).join("/");
}

/** Credo reads text after the check name as part of the name, so its reason is the comment on the line above. */
function hasReason(root, file, lineNumber, line, kind) {
  if (kind !== "credo:disable") return reason.test(line);
  const previous = readFileSync(join(root, file), "utf8").split("\n")[lineNumber - 2] ?? "";
  return /^\s*#\s*\S/.test(previous) && !comment.test(previous);
}

/** Every suppression comment with its file, line and kind. */
export function findSuppressions(root = repositoryRoot) {
  const output = git(root, ["grep", "-n", "-I", "-E", posixComment, "--", ".", ...excluded]);
  const found = [];
  for (const row of output.split("\n").filter(Boolean)) {
    const match = /^(.+?):(\d+):(.*)$/.exec(row);
    const kind = match && comment.exec(match[3])?.[1];
    if (kind) found.push({ file: match[1], lineNumber: Number(match[2]), line: match[3], kind });
  }
  return found;
}

export function countSuppressions(found) {
  const counts = Object.fromEntries(kinds.map((kind) => [kind, {}]));
  for (const { file, kind } of found) counts[kind][directoryOf(file)] = (counts[kind][directoryOf(file)] ?? 0) + 1;
  return counts;
}

/** Messages for every suppression with no reason and every count above the baseline. */
export function suppressionProblems(baseline, found, root = repositoryRoot) {
  const problems = [];
  for (const { file, lineNumber, line, kind } of found) {
    if (!hasReason(root, file, lineNumber, line, kind)) {
      const how = kind === "credo:disable" ? "put the reason in a comment on the line above" : "end it with ` -- <why this check is wrong here>`";
      problems.push(`${file}:${lineNumber}: ${kind} has no reason; ${how}.`);
    }
  }
  const counts = countSuppressions(found);
  for (const kind of kinds) {
    for (const [directory, count] of Object.entries(counts[kind])) {
      const allowed = baseline?.[kind]?.[directory] ?? 0;
      if (count > allowed) problems.push(`${kind} in ${directory} rose from ${allowed} to ${count}. Fix the code the check flagged instead of suppressing it.`);
    }
  }
  return problems;
}

/** Every ignoreUntil date in a tracked TOML file that is before today. */
export function expiredIgnores(root = repositoryRoot, today = new Date().toISOString().slice(0, 10)) {
  const problems = [];
  for (const row of git(root, ["grep", "-n", "-I", "-E", "^[[:space:]]*ignoreUntil[[:space:]]*=", "--", "*.toml"]).split("\n").filter(Boolean)) {
    const match = /^(.+?):(\d+):.*?(\d{4}-\d{2}-\d{2})/.exec(row);
    if (match && match[3] < today) problems.push(`${match[1]}:${match[2]}: ignoreUntil ${match[3]} has passed. Re-check the advisory, then renew the date with a dated note or delete the ignore.`);
  }
  return problems;
}

/** The baseline lowered to the current counts; a rise stays a failure. */
export function lowered(baseline, found) {
  const counts = countSuppressions(found);
  return Object.fromEntries(
    kinds.map((kind) => [
      kind,
      Object.fromEntries(
        Object.entries(counts[kind])
          .map(([directory, count]) => [directory, Math.min(count, baseline?.[kind]?.[directory] ?? count)])
          .sort(([a], [b]) => a.localeCompare(b)),
      ),
    ]),
  );
}

if (import.meta.main) {
  const baseline = JSON.parse(readFileSync(join(repositoryRoot, baselineFile), "utf8"));
  const found = findSuppressions();
  const problems = [...suppressionProblems(baseline.suppressions, found), ...expiredIgnores()];
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exitCode = 1;
  else if (process.argv.includes("--write")) {
    writeFileSync(join(repositoryRoot, baselineFile), `${JSON.stringify({ ...baseline, suppressions: lowered(baseline.suppressions, found) }, null, 2)}\n`);
    console.log("Suppression baseline lowered to the current counts.");
  } else console.log("Suppressions hold: no count rose, every one has a reason, no ignoreUntil has passed.");
}
