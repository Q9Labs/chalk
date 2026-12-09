import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { mediaPlane } from "./runtime.mjs";
import { mergeShards, parseShard, shardOf } from "./latency-shards.mjs";

const here = import.meta.dirname;
const root = join(here, "..", "..");
const fakes = pathToFileURL(join(here, "latency-entry-fakes.mjs")).href;
// The same fakes latency-entry.test.mjs uses stand in for the browser, API and cloud; the shard and merge code stays real.
const preload = `import { registerHooks } from "node:module";
const faked = new Set(["./runtime.mjs", "./cleanup.mjs", "./media.mjs", "./proofs.mjs", "./latency-probe.mjs"]);
registerHooks({ resolve: (specifier, context, next) => (/\\/prod-proof\\/latency(-finish|-shards)?\\.mjs$/.test(context.parentURL ?? "") && faked.has(specifier) ? { url: ${JSON.stringify(fakes)}, shortCircuit: true } : next(specifier, context)) });`;

function measureShard(directory, name, env = {}) {
  const shard = join(directory, `${name}.json`);
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, join(here, "latency.mjs"), "--samples", "1", "--environment", "ci", "--tier", "manual", "--shard-out", shard], {
    cwd: directory,
    encoding: "utf8",
    env: { ...process.env, CHALK_PROOF_RUN_ID: name, ...env },
  });
  return { shard, result };
}

function merge(directory, shards, samples) {
  const out = join(directory, "merged");
  const result = spawnSync(process.execPath, [join(here, "latency-merge.mjs"), "--samples", String(samples), "--id", "nightly-1-latency", "--out", out, "--tier", "manual", "--environment", "ci", "--region", "r", "--size", "s", ...shards], {
    cwd: root,
    encoding: "utf8",
  });
  return { out, result };
}

test("shards measure without judging, and the merge judges all their cycles as one run", () => {
  const directory = mkdtempSync(join(tmpdir(), "latency-shards-"));
  try {
    const first = measureShard(directory, "shard-1");
    const second = measureShard(directory, "shard-2");
    for (const { shard, result } of [first, second]) {
      assert.equal(result.status, 0, result.stderr + result.stdout);
      assert.match(result.stdout, /Shard: 1 of 1 cycles kept/);
      assert.equal(existsSync(join(directory, ".private", "prod-proof", "shard-1", "scorecard-chalk_sfu.json")), false, "a shard writes no card");
      assert.equal(parseShard(JSON.parse(readFileSync(shard, "utf8")), shard).cycles.length, 1);
    }
    const merged = merge(directory, [first.shard, second.shard], 2);
    assert.equal(merged.result.status, 0, merged.result.stderr + merged.result.stdout);
    const card = JSON.parse(readFileSync(join(merged.out, "scorecard-chalk_sfu.json"), "utf8"));
    assert.equal(card.run.id, "nightly-1-latency");
    assert.equal(card.series.length, 2, "the card holds the cycles of both shards");
    assert.equal(Math.min(...card.metrics.map((metric) => metric.n)), 2);
    for (const name of ["latency.json", "latency-diagnostics-chalk_sfu.json"]) assert.equal(existsSync(join(merged.out, name)), true, `${name} was written`);

    const short = merge(directory, [first.shard, second.shard], 3);
    assert.notEqual(short.result.status, 0, "two kept cycles do not satisfy a run of three");
    assert.match(short.result.stdout, /2 of 3 cycles kept/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a shard that kept fewer cycles than it was given fails, and its file names the reason, never the error text", () => {
  const directory = mkdtempSync(join(tmpdir(), "latency-shards-"));
  try {
    const { shard, result } = measureShard(directory, "shard-relay", { FAKE_ICE_LOCAL: "relay" });
    assert.notEqual(result.status, 0);
    const cycles = JSON.parse(readFileSync(shard, "utf8")).cycles;
    assert.ok(cycles.length > 0 && cycles.every((cycle) => cycle.dropped === "cycle_failed"));
    assert.ok(cycles.every((cycle) => !("error" in cycle)));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a file that is not a shard of this plane is refused", () => {
  const cycle = { plane: mediaPlane, timestamp: "2026-12-09T10:00:00.000Z", sample: { "action.camera_toggle.off_ms": 10, other: null }, trace: {} };
  const shard = { schema: "chalk-latency-shard/1", startedAt: "2026-12-09T10:00:00.000Z", cycles: [cycle] };
  assert.equal(parseShard(shard, "ok"), shard);
  assert.throws(() => parseShard({ ...shard, schema: "other" }, "wrong schema"), /not a chalk-latency-shard\/1 file/);
  assert.throws(() => parseShard({ ...shard, cycles: [{ ...cycle, plane: "another_plane" }] }, "wrong plane"), /not a chalk_sfu cycle/);
  assert.throws(() => parseShard({ ...shard, cycles: [{ ...cycle, sample: { "action.camera_toggle.off_ms": "slow" } }] }, "bad sample"), /not metric to milliseconds/);
  assert.throws(() => parseShard({ ...shard, cycles: [{ plane: mediaPlane, timestamp: cycle.timestamp, dropped: "disk full: /secret/path" }] }, "bad drop"), /unknown drop reason/);
});

test("the merge orders cycles by when they were measured and keeps the earliest start", () => {
  const at = (timestamp) => ({ plane: mediaPlane, timestamp, dropped: "cycle_failed" });
  const merged = mergeShards([
    { startedAt: "2026-12-09T10:00:05.000Z", cycles: [at("2026-12-09T10:00:07.000Z"), at("2026-12-09T10:00:09.000Z")] },
    { startedAt: "2026-12-09T10:00:01.000Z", cycles: [at("2026-12-09T10:00:03.000Z"), at("2026-12-09T10:00:08.000Z")] },
  ]);
  assert.deepEqual(
    merged.cycles.map((cycle) => cycle.timestamp.slice(17, 19)),
    ["03", "07", "08", "09"],
  );
  assert.equal(merged.startedAt, "2026-12-09T10:00:01.000Z");
  assert.deepEqual(shardOf({ startedAt: "t", cycles: [{ plane: mediaPlane, timestamp: "x", dropped: "cycle_failed", error: "private" }] }).cycles, [{ plane: mediaPlane, timestamp: "x", dropped: "cycle_failed" }]);
});
