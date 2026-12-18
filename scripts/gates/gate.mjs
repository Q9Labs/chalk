#!/usr/bin/env node
// pnpm gate: the one command that says whether a change is ready.
//
//   pnpm gate                  checks what you changed since origin/master (committed, staged, unstaged and new files)
//   pnpm gate:fast             the quick lanes only (format, lint, hygiene, secrets, affected types); the pre-commit hook runs these
//   pnpm gate --full           every lane
//   pnpm gate --lane <id>      one lane again, such as `pnpm gate --lane ratchets`
//   pnpm gate --base <ref>     everything since another base
//   pnpm gate --files <path>   an explicit file list (repeat the flag)
//
// It selects the lanes the change needs, runs as many at once as the machine can hold, and when a lane fails it prints
// the command or the file to edit next. `pnpm lint` and `pnpm test` are single lanes of this, not a substitute for it.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { execFileSync } from "node:child_process";
import { repositoryRoot } from "../lib/repository.mjs";
import { nextSteps } from "./gate-hints.mjs";

const scopeFlags = ["--staged", "--base", "--full", "--files", "--target"];
const maxExplicitFiles = 150;

function git(args) {
  return execFileSync("git", args, { cwd: repositoryRoot, encoding: "utf8", maxBuffer: 1 << 26 });
}

/** The files a branch changed: committed since the merge base, staged, unstaged and untracked. */
export function changedSinceBase(base = "origin/master") {
  const mergeBase = git(["merge-base", "HEAD", base]).trim();
  const tracked = git(["diff", "--name-only", "--no-renames", "-z", mergeBase, "--"]).split("\0").filter(Boolean);
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean);
  return { mergeBase, files: [...new Set([...tracked, ...untracked])].sort() };
}

/** The scope arguments q9gate gets: the caller's own when it gave any, otherwise the staged files, otherwise the branch's changes. */
export function scopeArguments(args, { staged, changed, base = "origin/master" }) {
  if (args.some((argument) => scopeFlags.some((flag) => argument === flag || argument.startsWith(`${flag}=`)))) return { scopeArgs: [], note: undefined };
  if (staged.length > 0) return { scopeArgs: ["--staged"], note: `Checking ${staged.length} staged file(s).` };
  if (changed.files.length === 0) return { scopeArgs: ["--base", base], note: `Nothing differs from ${base}; checking the diff against it.` };
  if (changed.files.length > maxExplicitFiles) return { scopeArgs: ["--base", changed.mergeBase], note: `Checking ${changed.files.length} files changed since ${base}.` };
  return { scopeArgs: changed.files.flatMap((file) => ["--files", file]), note: `Checking ${changed.files.length} file(s) changed since ${base}, committed or not.` };
}

function runGate(commitArgs) {
  return new Promise((resolve) => {
    let output = "";
    const child = spawn(process.execPath, [path.join(repositoryRoot, "scripts/gates/commit.mjs"), ...commitArgs], { cwd: repositoryRoot, stdio: ["inherit", "pipe", "pipe"] });
    for (const [stream, sink] of [
      [child.stdout, process.stdout],
      [child.stderr, process.stderr],
    ]) {
      stream.on("data", (chunk) => {
        output += chunk;
        sink.write(chunk);
      });
    }
    child.on("close", (status) => resolve({ status: status ?? 1, output: stripVTControlCharacters(output) }));
  });
}

function failedLanes() {
  try {
    return JSON.parse(readFileSync(path.join(repositoryRoot, "gate.report.json"), "utf8"))
      .lanes.filter((lane) => lane.status === "failed")
      .map((lane) => lane.id);
  } catch {
    return [];
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const fast = args.includes("--fast");
  const passThrough = args.filter((argument) => argument !== "--fast" && argument !== "--");
  const hasBase = (() => {
    try {
      git(["rev-parse", "--verify", "--quiet", "origin/master"]);
      return true;
    } catch {
      return false;
    }
  })();
  const needsScope = !passThrough.some((argument) => scopeFlags.some((flag) => argument === flag || argument.startsWith(`${flag}=`)));
  if (needsScope && !hasBase && git(["diff", "--cached", "--name-only", "-z"]).split("\0").filter(Boolean).length === 0) {
    console.error("There is no origin/master to compare against: run `git fetch origin master`, or stage your files, or pass --files <path> or --full.");
    process.exit(2);
  }
  const { scopeArgs, note } = scopeArguments(passThrough, {
    staged: git(["diff", "--cached", "--name-only", "-z"]).split("\0").filter(Boolean),
    changed: needsScope && hasBase ? changedSinceBase() : { mergeBase: "", files: [] },
  });
  if (note) console.log(note);
  const result = await runGate([...(fast ? ["--fast"] : ["--local"]), ...scopeArgs, ...passThrough]);
  if (result.status === 0) process.exit(0);
  const steps = nextSteps(result.output, failedLanes());
  console.error(`\nThe Gate failed. Next:\n${steps.map((step) => `  - ${step}`).join("\n")}\n  - Then rerun \`pnpm gate\`; it checks the same files again.`);
  process.exit(result.status);
}
