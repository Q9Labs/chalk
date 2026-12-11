import assert from "node:assert/strict";
import test from "node:test";
import { createGatePlan, laneGroup, selectCiJobs } from "./chalk-gate-plan.mjs";

function withLaneGroup(group, read) {
  const previous = process.env.GATE_LANE_GROUP;
  process.env.GATE_LANE_GROUP = group;
  try {
    return read();
  } finally {
    if (previous === undefined) delete process.env.GATE_LANE_GROUP;
    else process.env.GATE_LANE_GROUP = previous;
  }
}

test("the one queue leak job runs every journey unsharded, and a full run keeps the shards", () => {
  const lane = () => createGatePlan(["scripts/dev/chalk.mjs"], { scope: "merge base to HEAD", services: "external", event: "merge_group" }).tasks.find((task) => task.id === "call-leaks");
  const merged = withLaneGroup("call-leaks", lane).command;
  assert.ok(!merged.includes("--shard"));
  assert.equal(merged[merged.indexOf("--out") + 1], "artifacts/call-leaks.json");
  assert.deepEqual(withLaneGroup("call-leaks-2", lane).command.slice(-2), ["--shard", "2/3"]);
  assert.deepEqual(
    selectCiJobs("--full").rootGroups.filter((group) => group.startsWith("call-leaks")),
    ["call-leaks-1", "call-leaks-2", "call-leaks-3"],
  );
  assert.equal(laneGroup("call-leaks"), "call-leaks-1");
});
