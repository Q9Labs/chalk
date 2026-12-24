import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { load } from "js-yaml";

const root = resolve(import.meta.dirname, "../..");
const workflow = (name) => load(readFileSync(resolve(root, ".github/workflows", name), "utf8"));
const nightly = workflow("nightly.yml");
const needsOf = (job) => [job.needs ?? []].flat();

test("A cut starts Nightly latency when its release publishes, and the run measures the cut's own images and records its verdict for Promote", () => {
  const latencyWorkflow = workflow("nightly-latency.yml");
  assert.equal(latencyWorkflow.on.workflow_run, undefined, "a finished cut no longer starts it");
  assert.deepEqual(Object.keys(latencyWorkflow.on.workflow_dispatch.inputs), ["samples", "shards", "sha", "release_id", "release_run_id", "manifest_artifact"]);
  const start = nightly.jobs["start-latency"];
  assert.deepEqual(needsOf(start), ["plan"], "it waits for the image manifest artifact, not for the release, the media archives or the proofs");
  assert.equal(start.permissions.actions, "write");
  assert.equal(nightly.jobs.release.permissions.actions, "read", "a caller of the release workflow never needs more than read");
  assert.equal(workflow("ci.yml").jobs["start-latency"], undefined, "the release workflow cannot hold a write token its callers do not grant");
  const run = start.steps[0].run;
  assert.match(run, /startswith\(\\"release-images-\\"\)/);
  assert.match(run, /gh workflow run nightly-latency\.yml .*-f sha="\$TARGET_SHA" -f release_id="\$release_id" -f release_run_id="\$GITHUB_RUN_ID" -f manifest_artifact="\$name"/);
  assert.match(run, /no latency run starts; re-run the failed jobs to start it[^\n]*exit 1/, "a release that fails before its images start none, and the job fails so a failed-jobs re-run starts it");
  assert.match(run, /created_at >= \\"\$began\\"/, "a re-run does not take the manifest of its earlier attempt");
  assert.ok(!needsOf(nightly.jobs.record).includes("start-latency"), "a cut is held on its proofs, not on its latency run");
  const { target, latency, record } = latencyWorkflow.jobs;
  assert.equal(latency.uses, "./.github/workflows/nightly-proofs.yml");
  assert.deepEqual(needsOf(latency), ["target"]);
  assert.match(latency.if, /needs\.target\.outputs\.sha != ''/);
  assert.equal(latency.with.release_sha, "${{ needs.target.outputs.sha }}");
  assert.equal(latency.with.release_id, "${{ inputs.release_id }}");
  assert.equal(latency.with.release_run_id, "${{ inputs.release_run_id }}");
  assert.equal(latency.with.manifest_artifact, "${{ inputs.manifest_artifact }}");
  assert.equal(latency.with.proofs, "latency");
  assert.equal(latency.with.latency_shards, "${{ inputs.shards || (fromJSON(inputs.samples || '60') > 1 && '2' || '1') }}");
  assert.match(latency.with.image_source, /inputs\.release_id != '' && 'manifest' \|\| 'build'/, "a cut's run pulls its digests; a person's dispatch builds");
  assert.equal(target.steps.at(-1).env.LATENCY_SHA, "${{ inputs.sha }}");
  assert.match(target.steps.at(-1).run, /release\.py latency_target/);
  assert.deepEqual(needsOf(record), ["target", "latency"]);
  assert.equal(record.permissions.deployments, "write");
  assert.equal(record.steps.at(-1).env.RELEASE_ID, "${{ inputs.release_id }}");
  assert.match(record.steps.at(-1).run, /release\.py record_latency/);
  const evaluate = record.steps.find((item) => item.id === "evaluate").run;
  assert.doesNotMatch(evaluate, /--latency-deferred/, "the latency card must hold every gated metric");
  assert.notEqual(latencyWorkflow.concurrency.group, nightly.concurrency.group, "a latency run does not hold up a cut");
  const lane = workflow("nightly-proofs.yml").jobs.lane;
  assert.equal(lane.env.IMAGE_SOURCE, "${{ inputs.image_source }}", "no lane builds the images the cut published");
  const manifest = lane.steps.find((item) => item.name === "Download the release manifest");
  assert.equal(manifest.with["run-id"], "${{ inputs.release_run_id || github.run_id }}");
  assert.equal(manifest.with.name, "${{ inputs.manifest_artifact || format('release-manifest-{0}', inputs.release_id) }}");
  const images = lane.steps.find((item) => item.id === "images").run;
  assert.match(images, /\.release_id == \$id and \.source_revision == \$sha/);
  assert.match(images, /@sha256:\[0-9a-f\]\{64\}/);
});

test("Auto-promote starts only by hand while it is off, and names the triggers that turn it on", () => {
  const source = readFileSync(resolve(root, ".github/workflows/auto-promote.yml"), "utf8");
  assert.deepEqual(load(source).on, { workflow_dispatch: null });
  // Restoring the commented triggers must give a workflow that wakes on the cut, its latency run and its cross-engine run.
  const restored = load(source.slice(source.indexOf("#   workflow_run:"), source.indexOf("\non:\n")).replaceAll(/^# {3}/gmu, ""));
  assert.deepEqual([...restored.workflow_run.workflows].sort(), ["nightly.yml", "nightly-cross-engine.yml", "nightly-latency.yml"].map((name) => workflow(name).name).sort());
  assert.deepEqual(restored.workflow_run.types, ["completed"]);
  assert.equal(restored.schedule.length, 1);
});
