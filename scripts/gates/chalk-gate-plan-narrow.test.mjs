import assert from "node:assert/strict";
import test from "node:test";
import { alwaysTaskIds, ciJobs, createGatePlan } from "./chalk-gate-plan.mjs";

const jobs = (files, event) => ciJobs(files, { event });
const selected = (files, event) =>
  createGatePlan(files, { scope: "merge base to HEAD", services: "external", event })
    .tasks.filter((task) => task.selected)
    .map((task) => task.id);

test("the Gate's own README selects the same lanes as any other document, locally and in CI", () => {
  for (const event of [undefined, "pull_request", "merge_group"]) {
    assert.deepEqual(selected(["scripts/gates/README.md"], event), selected(["docs/observability.md"], event));
    assert.deepEqual(jobs([".github/workflows/README.md"], event).rootGroups, ["checks"]);
  }
  const local = createGatePlan(["scripts/gates/README.md"], { scope: "explicit" });
  assert.equal(local.full, false);
  const lanes = local.tasks.filter((task) => task.selected).map((task) => task.id);
  assert.deepEqual(lanes.toSorted(), [...alwaysTaskIds].toSorted());
});

test("a baseline edit runs the lanes that read it and no job beyond checks, so it does not start the dashboard or call lanes", () => {
  const readers = { "analysis-baseline": ["complexity", "dead-code", "duplication"], "explicit-any-baseline": ["explicit-any"], "mock-call-baseline": ["mock-calls"], ratchets: ["ratchets"] };
  for (const [name, lanes] of Object.entries(readers)) {
    const files = [`scripts/gates/${name}.json`];
    assert.deepEqual(jobs(files, "pull_request").rootGroups, ["checks"], name);
    for (const lane of lanes) assert.ok(selected(files, "pull_request").includes(lane), `${name} selects ${lane}`);
  }
});
