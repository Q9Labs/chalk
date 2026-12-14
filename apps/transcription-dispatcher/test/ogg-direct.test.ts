import { describe, expect, it } from "vitest";
import { validateAssignment } from "../src/assignment.js";
import type { TranscriptionAssignment } from "../src/assignment-types.js";
import { MaiTranscribeProvider } from "../src/mai-provider.js";
import { normalizeTranscriptChunk } from "../src/normalize.js";
import { validateSpeakerTurnManifest } from "../src/speaker-turn-manifest.js";

const policy = { timeoutMs: 5000, maxAudioBytes: 1_000_000, maxAudioSeconds: 60, maxResponseBytes: 100_000, maxTextChars: 10_000, maxSegments: 100, maxWords: 1000, maxRetries: 0, retryBaseDelayMs: 0, retryMaxDelayMs: 0, circuitFailureThreshold: 5, circuitCooldownMs: 1000 };
const speechFrame = Uint8Array.from(Buffer.from("789e1ea1e7fc954d4eaa18063ebf59e508c950ce163c5b006d0547d854536196d614a226773b5e7c893df9af1e6db63a70b60428378a519b4032a5f435bea10c199bfabbb6bd", "hex"));
const sourceSpans = [
  [840 * 48, 2_160 * 48, 0],
  [4_340 * 48, 5_660 * 48, 1_320 * 48],
] as const;
const packedTicks = 2_640 * 48;

function oggCRC(page: Uint8Array): number {
  let checksum = 0;
  for (const octet of page) {
    checksum ^= octet << 24;
    for (let bit = 0; bit < 8; bit++) checksum = (checksum & 0x80000000 ? (checksum << 1) ^ 0x04c11db7 : checksum << 1) >>> 0;
  }
  return checksum >>> 0;
}

function lacing(length: number): number[] {
  const values: number[] = [];
  while (length >= 255) {
    values.push(255);
    length -= 255;
  }
  values.push(length);
  return values;
}

function page(serial: number, sequence: number, headerType: number, granule: number, packets: Uint8Array[]): Uint8Array {
  const segments = packets.flatMap((packet) => lacing(packet.length));
  if (segments.length > 255) throw new Error("test page has too many segments");
  const payloadBytes = packets.reduce((sum, packet) => sum + packet.length, 0);
  const output = new Uint8Array(27 + segments.length + payloadBytes);
  const view = new DataView(output.buffer);
  output.set([0x4f, 0x67, 0x67, 0x53, 0, headerType], 0);
  view.setBigUint64(6, BigInt(granule), true);
  view.setUint32(14, serial, true);
  view.setUint32(18, sequence, true);
  output[26] = segments.length;
  output.set(segments, 27);
  let offset = 27 + segments.length;
  for (const packet of packets) {
    output.set(packet, offset);
    offset += packet.length;
  }
  view.setUint32(22, oggCRC(output), true);
  return output;
}

function opusHead(): Uint8Array {
  const output = new Uint8Array(19);
  const view = new DataView(output.buffer);
  output.set(Buffer.from("OpusHead", "ascii"), 0);
  output[8] = 1;
  output[9] = 1;
  view.setUint16(10, 0, true);
  view.setUint32(12, 48_000, true);
  view.setUint16(16, 0, true);
  output[18] = 0;
  return output;
}

function opusTags(withSpans: boolean): Uint8Array {
  const encoder = new TextEncoder();
  const vendor = encoder.encode("ogg-direct-test");
  const comment = withSpans ? encoder.encode(`CHALK_SOURCE_SPANS=${JSON.stringify({ v: 1, timebase: "opus48k", spans: sourceSpans })}`) : new Uint8Array();
  const output = new Uint8Array(8 + 4 + vendor.length + 4 + (withSpans ? 4 + comment.length : 0));
  const view = new DataView(output.buffer);
  output.set(encoder.encode("OpusTags"), 0);
  view.setUint32(8, vendor.length, true);
  output.set(vendor, 12);
  let offset = 12 + vendor.length;
  view.setUint32(offset, withSpans ? 1 : 0, true);
  offset += 4;
  if (withSpans) {
    view.setUint32(offset, comment.length, true);
    offset += 4;
    output.set(comment, offset);
  }
  return output;
}

function directOgg(withSpans = true): Uint8Array {
  const serial = 42;
  const audioPackets = Array.from({ length: 132 }, () => speechFrame);
  const pages = [page(serial, 0, 2, 0, [opusHead()]), page(serial, 1, 0, 0, [opusTags(withSpans)]), page(serial, 2, 4, packedTicks, audioPackets)];
  const output = new Uint8Array(pages.reduce((sum, item) => sum + item.length, 0));
  let offset = 0;
  for (const item of pages) {
    output.set(item, offset);
    offset += item.length;
  }
  return output;
}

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

  it("keeps a segment's text when MAI returns a zero-length and an inverted word", async () => {
    const audio = directOgg(false);
    const fetchImpl: typeof fetch = async () =>
      Response.json({
        text: "hello there friend",
        segments: [{ start: 0.5, end: 1.5, text: "hello there friend" }],
        words: [
          { start: 0.5, end: 0.5, word: "hello" },
          { start: 1, end: 0.8, word: "there" },
          { start: 1.2, end: 1.5, word: "friend" },
        ],
        usage: { cost: 0.00025 },
      });
    const repairs: string[] = [];
    const provider = new MaiTranscribeProvider({ fetch: fetchImpl, token: "token", policy });
    const result = await provider.transcribe({ audio, contentType: "audio/ogg", chunkId: "ogg-word-repair", transcriptLanguage: { mode: "fixed", language: "en" }, onTimingRepair: (repair) => repairs.push(repair.fieldPath) });
    expect(repairs).toEqual(["words[0].end", "words[1].end"]);
    expect(result.words?.map((word) => word.word)).toEqual(["hello", "friend"]);
    expect(result.segments[0]).toMatchObject({ text: "hello there friend", useSegmentText: true });
  });

  it("keeps the segment text when every word token MAI returned is blank", async () => {
    const audio = directOgg(false);
    const fetchImpl: typeof fetch = async () =>
      Response.json({
        text: "hello there",
        segments: [{ start: 0.5, end: 1.5, text: "hello there" }],
        words: [
          { start: 0.5, end: 1, word: "" },
          { start: 1, end: 1.5, word: " " },
        ],
        usage: { cost: 0.00025 },
      });
    const repairs: string[] = [];
    const provider = new MaiTranscribeProvider({ fetch: fetchImpl, token: "token", policy });
    const result = await provider.transcribe({ audio, contentType: "audio/ogg", chunkId: "ogg-blank-words", transcriptLanguage: { mode: "fixed", language: "en" }, onTimingRepair: (repair) => repairs.push(`${repair.fieldPath}:${repair.reason}`) });
    expect(repairs).toEqual(["words[0].word:empty_word", "words[1].word:empty_word"]);
    expect(result.words).toEqual([]);
    expect(result.segments[0]).toMatchObject({ text: "hello there", useSegmentText: true });
  });

  it("still fails when MAI omits word timestamps for speech", async () => {
    const audio = directOgg(false);
    const fetchImpl: typeof fetch = async () => Response.json({ text: "hello", segments: [{ start: 0.5, end: 1, text: "hello" }], words: [], usage: { cost: 0.00025 } });
    const provider = new MaiTranscribeProvider({ fetch: fetchImpl, token: "token", policy });
    await expect(provider.transcribe({ audio, contentType: "audio/ogg", chunkId: "ogg-no-words", transcriptLanguage: { mode: "fixed", language: "en" } })).rejects.toThrow("MAI omitted requested word timestamps");
  });

  it("keeps a zero-length word inside MAI's end padding in the cue text", async () => {
    const audio = directOgg(false);
    const fetchImpl: typeof fetch = async () =>
      Response.json({
        text: "see you",
        segments: [{ start: 2, end: 2.66, text: "see you" }],
        words: [
          { start: 2, end: 2.3, word: "see" },
          { start: 2.65, end: 2.65, word: "you" },
        ],
        usage: { cost: 0.00025 },
      });
    const provider = new MaiTranscribeProvider({ fetch: fetchImpl, token: "token", policy });
    const result = await provider.transcribe({ audio, contentType: "audio/ogg", chunkId: "ogg-end-word", transcriptLanguage: { mode: "fixed", language: "en" } });
    expect(result.durationMs).toBe(2_640);
    const identity = { kind: "participant" as const, participantRef: "p1", participantGeneration: 1, trackId: "t1", trackEpoch: "e1" };
    const document = normalizeTranscriptChunk({
      jobId: "job",
      episodeId: "episode",
      episodeStartMs: 0,
      episodeEndMs: 2_640,
      sourceStartMs: 0,
      sourceEndMs: 2_640,
      manifest: {
        schemaVersion: "recording-transcription-source.v1",
        tenantId: "tenant",
        recordingId: "recording",
        episodeId: "episode",
        captureEpoch: 1,
        durationMs: 2_640,
        timebase: "recording_relative_ms",
        presentationSha256: "a".repeat(64),
        turns: [{ startMs: 0, endMs: 2_640, identity, trackClass: "microphone", displayNameSnapshot: "Ada", overlap: false }],
      },
      provider: result,
      attempt: 1,
      measuredAudioMs: 2_640,
      sourceIdentity: identity,
      sourceTrackClass: "microphone",
    });
    expect(document.cues.map((cue) => cue.text)).toEqual(["see you"]);
  });

  it("rejects a corrupted Ogg page before uploading", async () => {
    const audio = directOgg();
    audio[audio.length - 1]! ^= 1;
    const provider = new MaiTranscribeProvider({ fetch, token: "token", policy });
    await expect(provider.transcribe({ audio, contentType: "audio/ogg", chunkId: "ogg-corrupt" })).rejects.toMatchObject({ kind: "schema" });
  });
});
