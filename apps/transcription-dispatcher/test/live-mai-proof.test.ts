import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MaiTranscribeProvider } from "../src/mai-provider.js";

const policy = { timeoutMs: 60_000, maxAudioBytes: 5_000_000, maxAudioSeconds: 60, maxResponseBytes: 1_000_000, maxTextChars: 100_000, maxSegments: 1_000, maxWords: 10_000, maxRetries: 0, retryBaseDelayMs: 0, retryMaxDelayMs: 0, circuitFailureThreshold: 5, circuitCooldownMs: 1000 };

// Opt-in live proof. The key is supplied only as OPENROUTER_API_KEY in the
// child process environment and is never written to the report.
describe("live OpenRouter MAI audio-format proof", () => {
  it("transcribes the same spoken English through FLAC/WAV packing and direct Ogg", async () => {
    const token = process.env.OPENROUTER_API_KEY;
    const directory = process.env.CHALK_MAI_LIVE_DIR;
    if (!token || !directory) return;
    const provider = new MaiTranscribeProvider({ fetch, token, policy });
    const request = { transcriptLanguage: { mode: "fixed" as const, language: "en" } };
    const flac = await provider.transcribe({ ...request, audio: readFileSync(join(directory, "sample.flac")), contentType: "audio/flac" });
    const ogg = await provider.transcribe({ ...request, audio: readFileSync(join(directory, "sample.ogg")), contentType: "audio/ogg" });
    const overlap = flac.text.trim().toLowerCase() === ogg.text.trim().toLowerCase();
    const firstFlac = flac.words?.[0];
    const firstOgg = ogg.words?.[0];
    const timingDelta = firstFlac && firstOgg ? Math.abs(firstFlac.startSeconds - firstOgg.startSeconds) : Number.NaN;
    const report = {
      flac: { text: flac.text, duration_ms: flac.durationMs, cost_usd: flac.providerReportedCostUsd, words: flac.words?.slice(0, 8) },
      ogg: { text: ogg.text, duration_ms: ogg.durationMs, cost_usd: ogg.providerReportedCostUsd, words: ogg.words?.slice(0, 8) },
      exact_text_match: overlap,
      first_word_start_delta_seconds: timingDelta,
      total_cost_usd: (flac.providerReportedCostUsd ?? 0) + (ogg.providerReportedCostUsd ?? 0),
    };
    writeFileSync(join(directory, "live-mai-proof.json"), `${JSON.stringify(report, null, 2)}\n`);
    console.log(`live MAI proof: ${JSON.stringify(report)}`);
    expect(flac.text.trim().length).toBeGreaterThan(10);
    expect(ogg.text.trim().length).toBeGreaterThan(10);
    expect(report.total_cost_usd).toBeLessThan(1);
  }, 180_000);
});
