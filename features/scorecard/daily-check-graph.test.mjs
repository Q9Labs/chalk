import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { load } from "js-yaml";

const root = resolve(import.meta.dirname, "../..");
const workflow = (name) => load(readFileSync(resolve(root, ".github/workflows", name), "utf8"));
const daily = workflow("daily-production-check.yml");

test("GitHub's late schedule starts no production proof; the uptime Worker starts the daily check", () => {
  for (const name of ["real-call-proof.yml", "daily-production-check.yml"]) assert.equal(workflow(name).on.schedule, undefined, name);
  const starter = readFileSync(resolve(root, "infrastructure/uptime-worker/src/daily-check.ts"), "utf8");
  const started = /actions\/workflows\/([\w-]+\.yml)\/dispatches/.exec(starter)?.[1];
  assert.equal(started, "daily-production-check.yml");
  assert.ok(existsSync(resolve(root, ".github/workflows", started)));
  assert.ok("workflow_dispatch" in daily.on);
});

test("the daily proof runs only after a read that found nobody in a call, and a skip or a failure is told", () => {
  assert.equal(daily.jobs.proof.needs, "classes");
  assert.equal(daily.jobs.proof.if, "${{ needs.classes.outputs.running == 'false' }}");
  assert.equal(daily.jobs.proof.with.environment, "production");
  assert.match(daily.jobs.tell.if, /always\(\) && github\.ref == 'refs\/heads\/master' && needs\.proof\.result != 'success'/);
  assert.deepEqual(daily.jobs.tell.needs, ["classes", "proof"]);
});
