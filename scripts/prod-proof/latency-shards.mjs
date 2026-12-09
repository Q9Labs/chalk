// A latency run can be split across hosts: each shard measures part of the cycles and writes a shard file, and latency-merge.mjs judges
// all the cycles together, so the percentiles come from the same 60 cycles a single host would give. A shard file is public by
// construction: it keeps the numbers and enum values of each cycle, and for a dropped cycle only the reason, never the error text.
import { mediaPlane, save } from "./runtime.mjs";

export const SHARD_SCHEMA = "chalk-latency-shard/1";
const DROP_REASONS = ["wrong_media_plane", "cycle_failed", "teardown_failed"];

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

export function shardOf(report) {
  const cycles = report.cycles.map(({ plane, timestamp, dropped, sample, trace, browser }) => (dropped ? { plane, timestamp, dropped } : { plane, timestamp, sample, trace, browser }));
  return { schema: SHARD_SCHEMA, startedAt: report.startedAt, cycles };
}

// parseShard rejects a file that is not a shard of this plane, so a wrong download fails the merge instead of shaping the card.
export function parseShard(value, label) {
  if (!isObject(value) || value.schema !== SHARD_SCHEMA) throw new Error(`${label}: not a ${SHARD_SCHEMA} file`);
  if (typeof value.startedAt !== "string" || !Array.isArray(value.cycles)) throw new Error(`${label}: shard needs startedAt and cycles`);
  for (const [index, cycle] of value.cycles.entries()) {
    const where = `${label}: cycle ${index + 1}`;
    if (!isObject(cycle) || cycle.plane !== mediaPlane || typeof cycle.timestamp !== "string") throw new Error(`${where} is not a ${mediaPlane} cycle`);
    if (cycle.dropped !== undefined) {
      if (!DROP_REASONS.includes(cycle.dropped)) throw new Error(`${where} has an unknown drop reason`);
      continue;
    }
    if (!isObject(cycle.sample) || !Object.values(cycle.sample).every((ms) => ms === null || Number.isFinite(ms))) throw new Error(`${where} has a sample that is not metric to milliseconds`);
    if (!isObject(cycle.trace)) throw new Error(`${where} has no trace`);
  }
  return value;
}

// mergeShards puts the cycles of every shard in the order they were measured.
export function mergeShards(shards) {
  if (shards.length === 0) throw new Error("no shard to merge");
  const cycles = shards.flatMap((shard) => shard.cycles).sort((left, right) => left.timestamp.localeCompare(right.timestamp));
  const startedAt = shards.map((shard) => shard.startedAt).sort()[0];
  return { startedAt, cycles };
}

// writeShard saves what one shard measured: the full report beside the other private evidence, and the shard file for the merge.
// A shard that could not set up, or kept fewer cycles than it was given, fails here so the run stops before the merge.
export async function writeShard(report, settings, directory) {
  await save(`${directory}/latency.json`, report);
  await save(settings.shardOut, shardOf(report));
  const kept = report.cycles.filter((cycle) => !cycle.dropped).length;
  console.log(`Shard: ${kept} of ${settings.samples} cycles kept, ${report.cycles.length - kept} dropped`);
  if (report.error || report.cleanupError || kept < settings.samples) process.exitCode = 1;
}
