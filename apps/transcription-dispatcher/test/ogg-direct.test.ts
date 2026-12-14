import { describe, expect, it } from "vitest";
import { validateAssignment } from "../src/assignment.js";
import type { TranscriptionAssignment } from "../src/assignment-types.js";
import { MaiTranscribeProvider } from "../src/mai-provider.js";
import { validateSpeakerTurnManifest } from "../src/speaker-turn-manifest.js";

import { directOgg, policy } from "./ogg-fixture.js";

function assignment(contentType: "audio/flac" | "audio/ogg"): TranscriptionAssignment {
  const checksum = "a".repeat(64);
  return {
    jobId: "job-1",
    tenantId: "tenant-1",
    episodeId: "episode-1",
    recordingId: "recording-1",
    presentationSha256: checksum,
    sourceExpiresAt: "2030-01-01T00:00:00.000Z",
    attempt: 1,
    leaseToken: "lease",
    leaseExpiresAt: "2030-01-01T00:00:00.000Z",
    chunk: {
      chunkId: "chunk-1",
      inputObjectKey: "input.ogg",
      inputUrl: "https://objects.example.test/input?X-Amz-Expires=600",
      inputUrlExpiresAt: "2030-01-01T00:00:00.000Z",
      inputContentType: contentType,
      inputSizeBytes: 100,
      inputSha256: checksum,
      episodeStartMs: 1_000,
      episodeEndMs: 2_000,
      sourceStartMs: 1_000,
      sourceEndMs: 2_000,
      chunkIndex: 0,
      generation: 1,
      allocationId: "allocation-1",
      objectVersion: "1",
      objectEtag: "etag",
      sourceIdentity: { kind: "participant", participantRef: "participant-1", participantGeneration: 2, trackId: "track-1", trackEpoch: "1" },
      sourceTrackClass: "microphone",
      displayNameSnapshot: "Speaker",
      overlap: false,
    },
    manifest: { inputUrl: "https://objects.example.test/manifest?X-Amz-Expires=600", expiresAt: "2030-01-01T00:00:00.000Z", contentType: "application/json", sizeBytes: 100, sha256: checksum },
    outputPutUrl: "https://objects.example.test/output?X-Amz-Expires=600",
    outputPutUrlExpiresAt: "2030-01-01T00:00:00.000Z",
    outputContentType: "application/json",
  };
}

function manifest(contentType: "audio/flac" | "audio/ogg", codec = contentType === "audio/ogg" ? "opus" : "flac") {
  const checksum = "a".repeat(64);
  return {
    schema_version: "recording-transcription-source.v1",
    tenant_id: "tenant-1",
    recording_id: "recording-1",
    episode_id: "episode-1",
    capture_epoch: 1,
    duration_ms: 5_000,
    timebase: "recording_relative_ms",
    presentation_sha256: checksum,
    producer: { render_job_id: "render-1", attempt_count: 1, fencing_generation: 1, envelope_sha256: checksum },
    chunk_policy: { version: "recording-transcription-chunks.v1", max_duration_ms: 300_000, context_ms: 0, codec, sample_rate_hz: codec === "opus" ? 48_000 : 16_000, channels: 1 },
    chunks: [
      {
        chunk_id: "chunk-1",
        chunk_index: 0,
        generation: 1,
        participant_ref: "participant-1",
        participant_generation: 2,
        display_name_snapshot: "Speaker",
        identity_kind: "participant",
        track_id: "track-1",
        track_epoch: "1",
        track_class: "microphone",
        start_ms: 1_000,
        end_ms: 2_000,
        source_start_ms: 1_000,
        source_end_ms: 2_000,
        overlap: false,
        storage: { allocation_id: "allocation-1", object_key: "input.ogg", object_version: "1", etag: "etag", content_type: contentType, byte_size: 100, sha256: checksum },
      },
    ],
  };
}

describe("direct Ogg transcription assignment", () => {
  it("accepts audio/ogg in the assignment and Opus in the speaker-turn manifest", () => {
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const wire = {
      job_id: "job-1",
      tenant_id: "tenant-1",
      episode_id: "episode-1",
      recording_id: "recording-1",
      presentation_sha256: "a".repeat(64),
      source_expires_at: expiresAt,
      attempt: 1,
      lease_token: "lease",
      lease_expires_at: expiresAt,
      chunk: {
        chunk_id: "chunk-1",
        input_object_key: "input.ogg",
        input_url: "https://objects.example.test/input?X-Amz-Expires=600",
        input_url_expires_at: expiresAt,
        input_content_type: "audio/ogg",
        input_size_bytes: 100,
        input_sha256: "a".repeat(64),
        episode_start_ms: 1_000,
        episode_end_ms: 2_000,
        source_start_ms: 1_000,
        source_end_ms: 2_000,
        chunk_index: 0,
        generation: 1,
        allocation_id: "allocation-1",
        object_version: "1",
        object_etag: "etag",
        source_identity: { kind: "participant", participant_ref: "participant-1", participant_generation: 2, track_id: "track-1", track_epoch: "1" },
        source_track_class: "microphone",
        display_name_snapshot: "Speaker",
        overlap: false,
      },
      manifest: { input_url: "https://objects.example.test/manifest?X-Amz-Expires=600", expires_at: expiresAt, content_type: "application/json", size_bytes: 100, sha256: "a".repeat(64) },
      output_put_url: "https://objects.example.test/output?X-Amz-Expires=600",
      output_put_url_expires_at: expiresAt,
      output_content_type: "application/json",
    };
    expect(validateAssignment(wire).chunk.inputContentType).toBe("audio/ogg");

    const parsed = validateSpeakerTurnManifest(manifest("audio/ogg"), assignment("audio/ogg"));
    expect(parsed.turns).toHaveLength(1);
    expect(() => validateSpeakerTurnManifest(manifest("audio/ogg", "flac"), assignment("audio/ogg"))).toThrow("manifest source content type is invalid");
    expect(() => validateSpeakerTurnManifest(manifest("audio/ogg"), assignment("audio/flac"))).toThrow("manifest chunk authority does not match");
  });
});

describe("direct Ogg MAI upload", () => {
  it("passes Ogg bytes through unchanged and maps provider timings through the embedded span map", async () => {
    const audio = directOgg();
    const uploads: Array<{ format: string; bytes: Buffer }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const body = (await request.json()) as { input_audio: { data: string; format: string } };
      uploads.push({ format: body.input_audio.format, bytes: Buffer.from(body.input_audio.data, "base64") });
      return Response.json({
        text: "hello again",
        segments: [{ start: 1.32, end: 2, text: "hello again" }],
        words: [
          { start: 1.34, end: 1.5, word: "hello" },
          { start: 1.5, end: 2, word: "again" },
        ],
        usage: { cost: 0.00025 },
      });
    };
    const provider = new MaiTranscribeProvider({ fetch: fetchImpl, token: "token", policy });
    const result = await provider.transcribe({ audio, contentType: "audio/ogg", chunkId: "ogg-direct", transcriptLanguage: { mode: "fixed", language: "en" } });

    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.format).toBe("ogg");
    expect(uploads[0]!.bytes.equals(Buffer.from(audio))).toBe(true);
    expect(result.durationMs).toBe(2_640);
    expect(result.providerReportedCostUsd).toBe(0.00025);
    expect(result.segments[0]).toMatchObject({ startSeconds: 4.34, endSeconds: 5.02 });
    expect(result.words?.[0]).toMatchObject({ startSeconds: 4.36, endSeconds: 4.52 });
    expect(result.words?.[1]).toMatchObject({ startSeconds: 4.52, endSeconds: 5.02 });
  });

  it("uses identity timing for a source-continuous Ogg without a span tag", async () => {
    const audio = directOgg(false);
    const fetchImpl: typeof fetch = async () =>
      Response.json({
        text: "hello",
        segments: [{ start: 0.5, end: 1, text: "hello" }],
        words: [{ start: 0.5, end: 1, word: "hello" }],
        usage: { cost: 0.00025 },
      });
    const provider = new MaiTranscribeProvider({ fetch: fetchImpl, token: "token", policy });
    const result = await provider.transcribe({ audio, contentType: "audio/ogg", chunkId: "ogg-identity", transcriptLanguage: { mode: "fixed", language: "en" } });
    expect(result.segments[0]).toMatchObject({ startSeconds: 0.5, endSeconds: 1 });
  });

  it("rejects a corrupted Ogg page before uploading", async () => {
    const audio = directOgg();
    audio[audio.length - 1]! ^= 1;
    const provider = new MaiTranscribeProvider({ fetch, token: "token", policy });
    await expect(provider.transcribe({ audio, contentType: "audio/ogg", chunkId: "ogg-corrupt" })).rejects.toMatchObject({ kind: "schema" });
  });
});
