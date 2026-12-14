import { describe, expect, it } from "vitest";
import { normalizeTranscriptChunk } from "../src/normalize.js";
import { parseProviderResult } from "../src/provider-response.js";
import type { ProviderTimingRepair } from "../src/provider-types.js";

const limits = { maxTextChars: 10_000, maxSegments: 100, maxWords: 1_000, audioSeconds: 10, provider: "openrouter" as const, model: "m", versionContract: "v" };

type Row = Record<string, unknown>;

function parse(words: Row[], segments: Row[] = [{ start: 0, end: 10, text: words.map((word) => word.word).join(" ") }], extra: Row = {}) {
  const repairs: ProviderTimingRepair[] = [];
  const result = parseProviderResult({ text: segments.map((segment) => segment.text).join(" "), segments, words, ...extra }, { ...limits, onTimingRepair: (repair) => repairs.push(repair) });
  return { result, repairs };
}

describe("MAI response quirks are repaired and reported instead of failing the chunk", () => {
  it("widens a zero-length word by 1 ms, at 0 s, mid-chunk and at the audio end", () => {
    const { result, repairs } = parse([
      { start: 0, end: 0, word: "first" },
      { start: 1, end: 1.5, word: "hello" },
      { start: 2, end: 2, word: "there" },
      { start: 10, end: 10, word: "last" },
    ]);
    expect(result.words).toEqual([
      { startSeconds: 0, endSeconds: 0.001, word: "first" },
      { startSeconds: 1, endSeconds: 1.5, word: "hello" },
      { startSeconds: 1.999, endSeconds: 2, word: "there" },
      { startSeconds: 9.999, endSeconds: 10, word: "last" },
    ]);
    expect(repairs.map((repair) => [repair.fieldPath, repair.reason])).toEqual([
      ["words[0].end", "zero_length"],
      ["words[2].end", "zero_length"],
      ["words[3].end", "zero_length"],
    ]);
  });

  it("drops the timing of an inverted word", () => {
    const { result, repairs } = parse([
      { start: 1, end: 1.5, word: "hello" },
      { start: 3, end: 2, word: "there" },
    ]);
    expect(result.words).toEqual([{ startSeconds: 1, endSeconds: 1.5, word: "hello" }]);
    expect(repairs).toEqual([{ fieldPath: "words[1].end", reason: "inverted", startSeconds: 3, endSeconds: 2 }]);
  });

  it("clamps codec padding past the audio end on segment and word ends, and a start past it too", () => {
    const { result, repairs } = parse(
      [
        { start: 9, end: 11.2, word: "padded" },
        { start: 10.4, end: 11.5, word: "beyond" },
      ],
      [{ start: 8, end: 11.9, text: "padded beyond" }],
      { duration: 10.6 },
    );
    expect(result.segments[0]).toMatchObject({ startSeconds: 8, endSeconds: 10 });
    expect(result.words).toEqual([
      { startSeconds: 9, endSeconds: 10, word: "padded" },
      { startSeconds: 9.999, endSeconds: 10, word: "beyond" },
    ]);
    expect(result.durationMs).toBe(10_000);
    expect(repairs.map((repair) => [repair.fieldPath, repair.reason])).toEqual([
      ["segments[0].end", "past_audio_end"],
      ["words[0].end", "past_audio_end"],
      ["words[1].start", "past_audio_end"],
      ["words[1].end", "past_audio_end"],
      ["words[1].end", "zero_length"],
      ["duration", "past_audio_end"],
    ]);
  });

  it("rounds a time just below zero up to 0", () => {
    const { result, repairs } = parse([{ start: -0.001, end: 0.4, word: "hi" }], [{ start: -0.02, end: 0.4, text: "hi" }]);
    expect(result.segments[0]).toMatchObject({ startSeconds: 0, endSeconds: 0.4 });
    expect(result.words).toEqual([{ startSeconds: 0, endSeconds: 0.4, word: "hi" }]);
    expect(repairs).toEqual([
      { fieldPath: "segments[0].start", reason: "negative_time", value: -0.02 },
      { fieldPath: "words[0].start", reason: "negative_time", value: -0.001 },
    ]);
  });

  it("clamps a confidence just outside [0, 1]", () => {
    const { result, repairs } = parse(
      [
        { start: 0, end: 1, word: "sure", confidence: 1.0000001 },
        { start: 1, end: 2, word: "unsure", confidence: -0.01 },
      ],
      [{ start: 0, end: 2, text: "sure unsure", confidence: 1.02 }],
    );
    expect(result.segments[0]?.confidence).toBe(1);
    expect(result.words?.map((word) => word.confidence)).toEqual([1, 0]);
    expect(repairs.map((repair) => [repair.fieldPath, repair.reason])).toEqual([
      ["segments[0].confidence", "confidence_out_of_range"],
      ["words[0].confidence", "confidence_out_of_range"],
      ["words[1].confidence", "confidence_out_of_range"],
    ]);
  });

  it("skips empty and whitespace-only word tokens", () => {
    const { result, repairs } = parse(
      [
        { start: 0, end: 0.5, word: "hello" },
        { start: 0.5, end: 0.6, word: "" },
        { start: 0.6, end: 0.7, word: "  " },
        { start: 0.7, end: 1, word: "there" },
      ],
      [{ start: 0, end: 1, text: "hello there" }],
    );
    expect(result.words?.map((word) => word.word)).toEqual(["hello", "there"]);
    expect(repairs.map((repair) => [repair.fieldPath, repair.reason])).toEqual([
      ["words[1].word", "empty_word"],
      ["words[2].word", "empty_word"],
    ]);
  });

  it("turns repaired words into in-order cues", () => {
    const { result } = parse(
      [
        { start: 0, end: 0, word: "hi" },
        { start: 0.2, end: 0.8, word: "you" },
        { start: 1.5, end: 1.5, word: "there" },
      ],
      [{ start: 0, end: 2, text: "hi you there" }],
    );
    const identity = { kind: "participant" as const, participantRef: "p1", participantGeneration: 1, trackId: "t1", trackEpoch: "e1" };
    const document = normalizeTranscriptChunk({
      jobId: "job",
      episodeId: "episode",
      episodeStartMs: 1_000,
      episodeEndMs: 3_000,
      sourceStartMs: 0,
      sourceEndMs: 2_000,
      manifest: {
        schemaVersion: "recording-transcription-source.v1",
        tenantId: "tenant",
        recordingId: "recording",
        episodeId: "episode",
        captureEpoch: 1,
        durationMs: 10_000,
        timebase: "recording_relative_ms",
        presentationSha256: "a".repeat(64),
        turns: [{ startMs: 1_000, endMs: 3_000, identity, trackClass: "microphone", displayNameSnapshot: "Ada", overlap: false }],
      },
      provider: result,
      attempt: 1,
      measuredAudioMs: 2_000,
      sourceIdentity: identity,
      sourceTrackClass: "microphone",
    });
    expect(document.cues.map((cue) => [cue.text, cue.startMs, cue.endMs])).toEqual([["hi you there", 1_000, 2_500]]);
  });
});

describe("structurally wrong MAI responses still fail the chunk", () => {
  const word = { start: 1, end: 2, word: "ok" };
  it.each([
    ["a word end far past the audio", [{ ...word, end: 12.5 }], undefined, {}, "provider timing exceeded bound"],
    ["a word start far below zero", [{ ...word, start: -1 }], undefined, {}, "provider timing exceeded bound"],
    ["a segment end far past the audio", [word], [{ start: 0, end: 30, text: "ok" }], {}, "provider timing exceeded bound"],
    ["an absurd duration", [word], undefined, { duration: 3_600 }, "provider timing exceeded bound"],
    ["an inverted segment", [word], [{ start: 3, end: 2, text: "ok" }], {}, "segment timing is invalid"],
    ["a missing word end", [{ start: 1, word: "ok" }], undefined, {}, "words[0].end is invalid"],
    ["a string time", [{ ...word, start: "1" }], undefined, {}, "words[0].start is invalid"],
    ["a NaN time", [{ ...word, end: Number.NaN }], undefined, {}, "words[0].end is invalid"],
    ["an infinite time", [{ ...word, end: Number.POSITIVE_INFINITY }], undefined, {}, "words[0].end is invalid"],
    ["a non-string word", [{ ...word, word: 7 }], undefined, {}, "words[0].word is invalid"],
    ["a confidence far out of range", [{ ...word, confidence: 1.5 }], undefined, {}, "words[0].confidence is invalid"],
    ["a non-number confidence", [{ ...word, confidence: "high" }], undefined, {}, "words[0].confidence is invalid"],
  ])("rejects %s", (_name, words, segments, extra, message) => {
    expect(() => parse(words, segments ?? [{ start: 0, end: 10, text: "ok" }], extra)).toThrow(message);
  });
});
