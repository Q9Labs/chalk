import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { prepareSpeechAudio } from "../src/speech-audio.js";

// Opt-in measurement harness for the legacy production dispatcher stage. The
// Go recorderworker baseline test generates the same 60-minute three-speaker
// class as ffmpeg FLAC chunks first.
describe("production FLAC dispatcher baseline", () => {
  it("decodes, trims, and packs the generated class", async () => {
    const directory = process.env.CHALK_PRODUCTION_BASELINE_DIR;
    if (!directory) return;
    const files = readdirSync(directory)
      .filter((name) => name.endsWith(".flac"))
      .sort();
    expect(files.length).toBe(36);
    const cpuStart = process.cpuUsage();
    const wallStart = performance.now();
    let wavBytes = 0;
    let batchCount = 0;
    let packedSeconds = 0;
    for (const file of files) {
      const prepared = await prepareSpeechAudio(readFileSync(join(directory, file)), 300, "audio/flac");
      for (const batch of prepared.batches) {
        expect(batch.format).toBe("wav");
        batchCount += 1;
        wavBytes += batch.audio.byteLength;
        packedSeconds += batch.durationSeconds;
      }
    }
    const cpu = process.cpuUsage(cpuStart);
    const report = {
      flac_files: files.length,
      batches: batchCount,
      wav_bytes: wavBytes,
      packed_seconds: packedSeconds,
      node_cpu_seconds: (cpu.user + cpu.system) / 1e6,
      wall_seconds: (performance.now() - wallStart) / 1000,
    };
    writeFileSync(join(directory, "dispatcher-baseline.json"), `${JSON.stringify(report, null, 2)}\n`);
    console.log(`production dispatcher baseline: ${JSON.stringify(report)}`);
  }, 300_000);
});
