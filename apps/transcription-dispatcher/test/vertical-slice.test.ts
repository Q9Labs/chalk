import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MaiTranscribeProvider } from "../src/mai-provider.js";

const policy = { timeoutMs: 5000, maxAudioBytes: 1_000_000, maxAudioSeconds: 60, maxResponseBytes: 100_000, maxTextChars: 10_000, maxSegments: 100, maxWords: 1000, maxRetries: 0, retryBaseDelayMs: 0, retryMaxDelayMs: 0, circuitFailureThreshold: 5, circuitCooldownMs: 1000 };

interface VerticalMetadata {
  batch_file: string;
  duration_ms: number;
  packed_start_seconds: number;
  packed_end_seconds: number;
  source_start_seconds: number;
  source_end_seconds: number;
}

// Cross-language vertical proof. The fixture is generated from a canonical
// recording_bundle.v3 by the Go bundle source builder immediately before this
// test runs; nothing here is a hand-written Ogg fixture.
describe("capture bundle to mock MAI vertical slice", () => {
  it("uploads the bundle-built Ogg unchanged and remaps provider time to recording time", async () => {
    const directory = process.env.CHALK_OPUS_VERTICAL_DIR;
    if (!directory) return;
    const metadata = JSON.parse(readFileSync(join(directory, "vertical.json"), "utf8")) as VerticalMetadata;
    const audio = readFileSync(join(directory, metadata.batch_file));
    const uploads: Array<{ format: string; bytes: Buffer }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const body = (await request.json()) as { input_audio: { data: string; format: string } };
      uploads.push({ format: body.input_audio.format, bytes: Buffer.from(body.input_audio.data, "base64") });
      return Response.json({
        text: "vertical proof",
        segments: [{ start: metadata.packed_start_seconds, end: metadata.packed_end_seconds, text: "vertical proof" }],
        words: [{ start: metadata.packed_start_seconds, end: metadata.packed_end_seconds, word: "vertical" }],
        usage: { cost: 0.00025 },
      });
    };
    const provider = new MaiTranscribeProvider({ fetch: fetchImpl, token: "token", policy });
    const result = await provider.transcribe({ audio, contentType: "audio/ogg", chunkId: "vertical-slice", transcriptLanguage: { mode: "fixed", language: "en" } });

    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.format).toBe("ogg");
    expect(uploads[0]!.bytes.equals(audio)).toBe(true);
    expect(result.durationMs).toBe(metadata.duration_ms);
    expect(result.providerReportedCostUsd).toBe(0.00025);
    expect(result.segments[0]?.startSeconds).toBeCloseTo(metadata.source_start_seconds, 6);
    expect(result.segments[0]?.endSeconds).toBeCloseTo(metadata.source_end_seconds, 6);
    expect(result.words?.[0]?.startSeconds).toBeCloseTo(metadata.source_start_seconds, 6);
    expect(result.words?.[0]?.endSeconds).toBeCloseTo(metadata.source_end_seconds, 6);
  });
});
