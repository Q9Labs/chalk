import assert from "node:assert/strict";
import test from "node:test";
import { laneHints, nextSteps } from "./gate-hints.mjs";
import { scopeArguments } from "./gate.mjs";

const changed = (files) => ({ mergeBase: "abc123", files });

test("the caller's own scope flag wins, then staged files, then every file changed since the base", () => {
  assert.deepEqual(scopeArguments(["--full"], { staged: ["a"], changed: changed(["b"]) }).scopeArgs, []);
  assert.deepEqual(scopeArguments(["--base=origin/dev"], { staged: [], changed: changed(["b"]) }).scopeArgs, []);
  assert.deepEqual(scopeArguments(["--lane", "ratchets"], { staged: ["a"], changed: changed(["b"]) }).scopeArgs, ["--staged"]);
  assert.deepEqual(scopeArguments([], { staged: [], changed: changed(["b.ts", "c.ts"]) }).scopeArgs, ["--files", "b.ts", "--files", "c.ts"]);
});

test("a large change is scoped by its merge base and an unchanged branch is checked against the base, never skipped", () => {
  const many = Array.from({ length: 151 }, (_, index) => `f${index}.ts`);
  assert.deepEqual(scopeArguments([], { staged: [], changed: changed(many) }).scopeArgs, ["--base", "abc123"]);
  assert.deepEqual(scopeArguments([], { staged: [], changed: changed([]) }).scopeArgs, ["--base", "origin/master"]);
});

test("each failure message the Gate prints maps to the command or file that fixes it", () => {
  const cases = [
    ["Unclaimed source file: apps/web/src/new.ts. Add this file to features.json.", /apps\/web\/src\/new\.ts is not in the feature map.*features\.json/],
    ["scripts/gates/chalk-gate-plan.mjs grew from 776 to 777 lines. Move the new code to its own file.", /may not grow: move the new code to its own file/],
    ["scripts/a.mjs:3: fallow-ignore has no reason; end it with ` -- <why>`.", /end the comment with ` -- <why/],
    ["osv-scanner.toml:3: ignoreUntil 2026-11-28 has passed. Re-check.", /renew the date with a dated note or delete the ignore/],
    [".github/workflows/ci.yml:3 should read: - uses: actions/checkout@abc # v7", /node scripts\/gates\/pins\.mjs --write/],
    ["scripts/gates/pins.mjs: nothing calls this script; call it or delete it", /has no caller: call it from a package\.json script or a workflow, or delete it/],
    ["Format issues found in above 1 files.", /pnpm run format/],
  ];
  for (const [output, expected] of cases) assert.match(nextSteps(output, []).join("\n"), expected, output);
});

test("a failed lane with no recognised message still names a command, and a message hint replaces the generic one", () => {
  assert.deepEqual(nextSteps("anything", ["types"]), [laneHints.types]);
  assert.match(nextSteps("anything", ["brand-new-lane"])[0], /pnpm gate --lane brand-new-lane/);
  assert.equal(nextSteps("Format issues found in above 1 files.", ["format"]).length, 1);
});

test("every Gate lane in the register that a hint names exists", async () => {
  const { gateTaskIds } = await import("./register.mjs");
  const known = new Set([...gateTaskIds(), "scope", "depcruise", "design-tokens"]);
  for (const id of Object.keys(laneHints)) assert.ok(known.has(id), `${id} is not a Gate lane`);
});
