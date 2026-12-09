#!/usr/bin/env node
// Judge the cycles of several latency shards as one run (see latency-shards.mjs).
//
//   node scripts/prod-proof/latency-merge.mjs --samples 60 --id nightly-123-latency --tier nightly --environment nightly \
//     --region github-hosted --size ubuntu-24-04 --out .private/prod-proof/nightly-123-latency shard-1.json shard-2.json
//
// It writes latency.json, scorecard-chalk_sfu.json (built by latency-card.mjs) and the diagnostics sidecar to --out, exactly as one host would, and exits non-zero
// when a budget is over, a metric timed out, or fewer than --samples cycles were kept across all the shards.
import { mkdir, readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { check } from "./runtime.mjs";
import { finish } from "./latency-finish.mjs";
import { mergeShards, parseShard } from "./latency-shards.mjs";

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      samples: { type: "string" },
      id: { type: "string" },
      out: { type: "string" },
      tier: { type: "string" },
      environment: { type: "string" },
      region: { type: "string" },
      size: { type: "string" },
    },
  });
  const samples = Number(values.samples);
  check(Number.isInteger(samples) && samples > 0 && samples <= 60, "--samples must be a whole number from 1 to 60", "configuration");
  for (const flag of ["id", "out", "tier", "environment", "region", "size"]) check(values[flag], `--${flag} is required`, "configuration");
  check(positionals.length > 0, "name at least one shard file", "configuration");
  const shards = await Promise.all(positionals.map(async (path) => parseShard(JSON.parse(await readFile(path, "utf8")), path)));
  const report = { ...mergeShards(shards), settings: { samples, shards: shards.length } };
  await mkdir(values.out, { recursive: true, mode: 0o700 });
  const scorecard = { tier: values.tier, environment: values.environment, region: values.region, size: values.size };
  await finish(report, { samples, headed: false, smoke: false, scorecard }, { runId: values.id, directory: values.out });
}

// The inputs are shard files, which hold nothing private, so the message can be shown as it is.
await main().catch((error) => {
  console.error(`Latency merge failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
