import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { load } from "js-yaml";

const root = resolve(import.meta.dirname, "../..");
const proofs = load(readFileSync(resolve(root, ".github/workflows/nightly-proofs.yml"), "utf8"));
const { prepare, lane, merge, proof } = proofs.jobs;
const needsOf = (job) => [job.needs ?? []].flat();

// A split latency lane is one lane per shard, and the merge job stands in for the lane a single host would have been.
test("A split latency run is judged together by one merge that writes the artifacts a single host would", () => {
  assert.equal(proofs.on.workflow_call.inputs.latency_shards.default, "1", "a caller that names no shard count gets one host");
  assert.equal(proofs.on.workflow_dispatch.inputs.latency_shards.default, "1");
  const latencyRun = load(readFileSync(resolve(root, ".github/workflows/nightly-latency.yml"), "utf8"));
  assert.equal(latencyRun.on.workflow_dispatch.inputs.shards.default, "2", "every cut's Nightly latency run is split across two hosts");
  assert.equal(lane.strategy.matrix.include, "${{ fromJSON(needs.prepare.outputs.matrix) }}");
  assert.deepEqual(needsOf(merge), ["prepare", "lane"]);
  assert.match(merge.if, /always\(\) && needs\.prepare\.outputs\.sharded == 'true'/);
  assert.deepEqual(needsOf(proof), ["prepare", "lane", "merge"], "the verdict waits for the merge");
  const upload = (name) => merge.steps.find((item) => item.with?.name === name);
  assert.equal(upload("scorecard-nightly-latency").with.path, "artifacts/scorecard-*.json", "the card has the name and shape the record job reads");
  assert.equal(upload("nightly-lane-latency").with.path, "lane/", "the lane result has the name the verdict reads");
  assert.match(merge.steps.find((item) => item.name === "Judge the shards as one latency run").run, /latency-merge\.mjs --samples "\$SAMPLES"/);
});

test("The lanes of a run are one per proof, and only latency is split, into shards that measure every cycle once", () => {
  const directory = mkdtempSync(join(tmpdir(), "latency-lanes-"));
  const output = join(directory, "output");
  const lanes = (shards, samples, names = "camera-share latency web-call") => {
    rmSync(output, { force: true });
    execFileSync("bash", ["-c", prepare.steps[0].run], { env: { ...process.env, GITHUB_OUTPUT: output, PROOFS: names, SAMPLES: samples, SHARDS: shards }, stdio: ["ignore", "ignore", "pipe"] });
    return Object.fromEntries(
      readFileSync(output, "utf8")
        .trim()
        .split("\n")
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
  };
  try {
    const whole = lanes("1", "60");
    assert.equal(whole.sharded, "false");
    assert.deepEqual(JSON.parse(whole.lanes), ["camera-share", "latency", "web-call"]);
    assert.deepEqual(
      JSON.parse(whole.matrix).find((entry) => entry.proof === "latency"),
      { proof: "latency", name: "latency", shard: 0, samples: 60 },
    );

    const split = lanes("3", "59");
    assert.equal(split.sharded, "true");
    assert.deepEqual(JSON.parse(split.lanes), ["camera-share", "latency", "web-call"], "the verdict still reads one latency lane");
    const shards = JSON.parse(split.matrix).filter((entry) => entry.proof === "latency");
    assert.deepEqual(
      shards.map((entry) => [entry.name, entry.shard, entry.samples]),
      [
        ["latency-1", 1, 20],
        ["latency-2", 2, 20],
        ["latency-3", 3, 19],
      ],
    );
    assert.equal(
      shards.reduce((total, entry) => total + entry.samples, 0),
      59,
      "the shards measure every cycle, no more",
    );
    assert.deepEqual(
      JSON.parse(split.matrix)
        .filter((entry) => entry.proof !== "latency")
        .map((entry) => entry.shard),
      [0, 0],
    );
    assert.throws(() => lanes("4", "3", "latency"), /Command failed/, "a shard with no cycle to measure is refused");
    assert.throws(() => lanes("5", "60", "latency"), /Command failed/, "more than 4 shards is refused");
    assert.throws(() => lanes("3", "61", "latency"), /Command failed/, "more cycles than a run can hold is refused before any host is made");
    assert.throws(() => lanes("1", "0", "latency"), /Command failed/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
