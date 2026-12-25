import assert from "node:assert/strict";
import test from "node:test";
import { ciJobs, createGatePlan, laneGroup, selectCiJobs } from "./chalk-gate-plan.mjs";

test("one leak job runs every journey on pull requests, in the merge queue and in a full run", () => {
  const lane = createGatePlan(["scripts/dev/chalk.mjs"], { scope: "merge base to HEAD", services: "external", event: "merge_group" }).tasks.find((task) => task.id === "call-leaks");
  assert.deepEqual(lane.command.slice(-2), ["--out", "artifacts/call-leaks.json"]);
  assert.equal(laneGroup("call-leaks"), "call-leaks");
  assert.ok(selectCiJobs("--full").rootGroups.includes("call-leaks"));
  for (const event of ["pull_request", "merge_group"]) assert.ok(ciJobs(["sdks/typescript/client/src/media/client.ts"], { event }).rootGroups.includes("call-leaks"), event);
});

test("the longest lanes have jobs of their own, so they do not lengthen the checks and build jobs", () => {
  assert.equal(laneGroup("release-contracts"), "release-contracts");
  assert.equal(laneGroup("call-performance"), "call-performance");
  assert.equal(laneGroup("build"), "build");
});
