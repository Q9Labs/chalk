import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execCommandSync } from "../lib/platform.mjs";
import { repositoryRoot } from "../lib/repository.mjs";

test("one Gate run reads each workspace manifest once per phase, not once per lane", (context) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "chalk-gate-plan-once-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  // Git writes one line per command it starts to this file, so the count needs no wrapper around git.
  const trace = path.join(directory, "git.trace");
  execCommandSync("pnpm", ["exec", "q9gate", "run", "--base", "HEAD", "--lane", "feature-map"], {
    cwd: repositoryRoot,
    env: { ...process.env, GIT_TRACE: trace, GATE_LANE_GROUP: undefined },
    stdio: "pipe",
  });
  const reads = readFileSync(trace, "utf8")
    .split("\n")
    .map((line) => /built-in: git show \S*:(\S+package\.json)/u.exec(line)?.[1])
    .filter(Boolean);
  assert.ok(reads.length > 0, "the plan reads the workspace manifests through git");
  // One plan selects the lanes and one runs them.
  assert.ok(reads.length <= 2 * new Set(reads).size, `${reads.length} reads of ${new Set(reads).size} manifests`);
});
