import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { validateAssignment } from "../src/assignment.js";
import { MaiTranscribeProvider } from "../src/mai-provider.js";
import { normalizeTranscriptChunk } from "../src/normalize.js";
import { validateSpeakerTurnManifest } from "../src/speaker-turn-manifest.js";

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
  // vertical.json is a plain speech batch. uneven-gap.json resumes speech 7 ms
  // after a talk spurt, which is not a whole 2.5 ms Opus frame: the batch must
  // still validate and map the resumed word to its own Recording time.
  it.each(["vertical.json", "uneven-gap.json"])("uploads the bundle-built Ogg unchanged and remaps provider time to recording time (%s)", async (fixture) => {
    const directory = process.env.CHALK_OPUS_VERTICAL_DIR;
    if (!directory) return;
    const metadata = JSON.parse(readFileSync(join(directory, fixture), "utf8")) as VerticalMetadata;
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

  // The Go half runs a whole in-process transcription attempt over encrypted
  // v3 bundles and writes the committed Ogg chunk, its manifest and the chunk
  // authority a worker claim carries. Speech runs 1.0-2.0 s and 4.5-5.5 s of
  // the Recording, so the chunk starts at 840 ms and packs both runs.
  it("turns a committed direct Ogg chunk into transcript cues at exact Recording time", async () => {
    const directory = process.env.CHALK_OPUS_VERTICAL_DIR;
    if (!directory) return;
    const audio = readFileSync(join(directory, "chunk.ogg"));
    const manifestBytes = readFileSync(join(directory, "manifest.json"));
    const authority = JSON.parse(readFileSync(join(directory, "assignment.json"), "utf8")) as { chunk: Record<string, unknown> } & Record<string, unknown>;
    const expires = new Date(Date.now() + 10 * 60_000).toISOString();
    const signed = (name: string) => `https://storage.test/${name}?X-Amz-Expires=600`;
    const assignment = validateAssignment({
      ...authority,
      job_id: "vertical-job",
      source_expires_at: expires,
      attempt: 1,
      lease_token: "lease",
      lease_expires_at: expires,
      chunk: { ...authority.chunk, input_url: signed("chunk"), input_url_expires_at: expires },
      manifest: { input_url: signed("manifest"), expires_at: expires, content_type: "application/json", size_bytes: manifestBytes.length, sha256: createHash("sha256").update(manifestBytes).digest("hex") },
      output_put_url: signed("result"),
      output_put_url_expires_at: expires,
      output_content_type: "application/json",
    });
    expect(assignment.chunk.inputContentType).toBe("audio/ogg");
    expect(createHash("sha256").update(audio).digest("hex")).toBe(assignment.chunk.inputSha256);
    const manifest = validateSpeakerTurnManifest(JSON.parse(manifestBytes.toString("utf8")), assignment);

    // The second run, after its 160 ms of context, starts at 1.48 s of packed audio.
    const fetchImpl: typeof fetch = async () => Response.json({ text: "second run", segments: [{ start: 1.48, end: 2.48, text: "second run" }], words: [{ start: 1.48, end: 2.48, word: "second" }], usage: { cost: 0.0004 } });
    const provider = new MaiTranscribeProvider({ fetch: fetchImpl, token: "token", policy });
    const result = await provider.transcribe({ audio, contentType: assignment.chunk.inputContentType, chunkId: assignment.chunk.chunkId, transcriptLanguage: { mode: "fixed", language: "en" } });
    const document = normalizeTranscriptChunk({
      jobId: assignment.jobId,
      episodeId: assignment.episodeId,
      episodeStartMs: assignment.chunk.episodeStartMs,
      episodeEndMs: assignment.chunk.episodeEndMs,
      sourceStartMs: assignment.chunk.sourceStartMs,
      sourceEndMs: assignment.chunk.sourceEndMs,
      manifest,
      provider: result,
      attempt: 1,
      measuredAudioMs: result.durationMs ?? 0,
      sourceIdentity: assignment.chunk.sourceIdentity,
      sourceTrackClass: assignment.chunk.sourceTrackClass,
    });

    expect(assignment.chunk.episodeStartMs).toBe(840);
    expect(document.cues).toHaveLength(1);
    expect(document.cues[0]).toMatchObject({ startMs: 4_500, endMs: 5_500, text: "second run" });
  });
});
