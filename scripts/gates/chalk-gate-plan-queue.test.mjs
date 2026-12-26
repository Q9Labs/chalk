import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ciJobs, createGatePlan, laneGroup, selectCiJobs } from "./chalk-gate-plan.mjs";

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

test("the Root gate asks for shard reports only when shards were planned, so the queue's one leak job needs none", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/gate.yml", import.meta.url), "utf8");
  const needles = [...workflow.matchAll(/contains\(needs\.changes\.outputs\.root_groups \|\| '', '([^']+)'\)/gu)].map((match) => match[1]);
  assert.deepEqual(needles, ["call-leaks-", "call-leaks-"]);
  const asksForShards = (event) => needles.every((needle) => JSON.stringify(ciJobs(["scripts/dev/chalk.mjs"], { event }).rootGroups).includes(needle));
  assert.equal(asksForShards("pull_request"), false, "this change selects no leak lane on a pull request");
  const plannedFor = (event) => ciJobs(["sdks/typescript/client/src/media/client.ts"], { event }).rootGroups;
  assert.ok(plannedFor("pull_request").includes("call-leaks-1"));
  assert.ok(needles.every((needle) => JSON.stringify(plannedFor("pull_request")).includes(needle)));
  assert.ok(plannedFor("merge_group").includes("call-leaks"));
  assert.ok(!needles.some((needle) => JSON.stringify(plannedFor("merge_group")).includes(needle)));
});

test("the merge queue skips the browser lanes only when no changed file can reach a browser", () => {
  const browserGroups = (files) => ciJobs(files, { event: "merge_group" }).rootGroups.filter((group) => /^(?:dashboard-|call-leaks|build$)/u.test(group));
  const blind = ["scripts/diagnose-call/report.mjs", "scripts/releases/github_release.py", "infrastructure/observability/production-alerts/collector.go", "infrastructure/recorder/images/cpu/Dockerfile"];
  for (const file of blind) assert.deepEqual(browserGroups([file]), [], file);
  assert.deepEqual(browserGroups(["apps/transcription-dispatcher/src/index.ts"]), ["build"]);
  assert.deepEqual(browserGroups(blind), []);
  // One file that is not on the list brings every browser lane back, and so does a path nobody has classified.
  for (const file of ["scripts/dev/chalk.mjs", "scripts/web-proof/board-local.mjs", "infrastructure/sfu/compose.yaml", "perf/budgets.json", "some/new/path.ts"]) {
    assert.ok(
      ["dashboard-engine", "dashboard-board"].every((group) => browserGroups([...blind, file]).includes(group)),
      file,
    );
    assert.ok(
      browserGroups([...blind, file]).some((group) => group.startsWith("call-leaks")),
      file,
    );
  }
});
