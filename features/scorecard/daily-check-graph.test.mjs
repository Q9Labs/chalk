import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { load } from "js-yaml";

const root = resolve(import.meta.dirname, "../..");
const workflow = (name) => load(readFileSync(resolve(root, ".github/workflows", name), "utf8"));
const daily = workflow("daily-production-check.yml");

test("only the daily check has a schedule, so every timed production call passes the live call guard first", () => {
  assert.equal(workflow("real-call-proof.yml").on.schedule, undefined);
  assert.deepEqual(daily.on.schedule, [{ cron: "35 19,20,21,22 * * *" }]);
});

test("the daily proof runs only after a read that found nobody in a call, and a skip or a failure is told", () => {
  assert.equal(daily.jobs.proof.needs, "classes");
  assert.equal(daily.jobs.proof.if, "${{ needs.classes.outputs.running == 'false' }}");
  assert.equal(daily.jobs.proof.with.environment, "production");
  assert.match(daily.jobs.tell.if, /always\(\) && github\.ref == 'refs\/heads\/master' && needs\.proof\.result != 'success'/);
  assert.deepEqual(daily.jobs.tell.needs, ["classes", "proof"]);
});
