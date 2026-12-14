import { describe, expect, it } from "vitest";
import { normalizeTranscriptChunk } from "../src/normalize.js";
import { parseProviderResult } from "../src/provider-response.js";
import type { ProviderTimingRepair } from "../src/provider-types.js";

const limits = { maxTextChars: 10_000, maxSegments: 100, maxWords: 1_000, maxAudioSeconds: 10, provider: "openrouter" as const, model: "m", versionContract: "v" };

function parse(words: Array<{ start: number; end: number; word: string }>, segments = [{ start: 0, end: 10, text: words.map((word) => word.word).join(" ") }]) {
  const repairs: ProviderTimingRepair[] = [];
  const result = parseProviderResult({ text: segments.map((segment) => segment.text).join(" "), segments, words }, { ...limits, onTimingRepair: (repair) => repairs.push(repair) });
  return { result, repairs };
}

describe("provider word timings", () => {
  it("widens a zero-length word by 1 ms instead of failing the whole transcript", () => {
    const { result, repairs } = parse([
      { start: 1, end: 1.5, word: "hello" },
      { start: 2, end: 2, word: "there" },
      { start: 2.1, end: 2.4, word: "friend" },
    ]);
    expect(result.words).toEqual([
      { startSeconds: 1, endSeconds: 1.5, word: "hello" },
      { startSeconds: 1.999, endSeconds: 2, word: "there" },
      { startSeconds: 2.1, endSeconds: 2.4, word: "friend" },
    ]);
    expect(repairs).toEqual([{ fieldPath: "words[1].end", startSeconds: 2, endSeconds: 2 }]);
  });

  it("keeps a zero-length word at 0 s and at the audio bound inside the audio", () => {
    const { result, repairs } = parse([
      { start: 0, end: 0, word: "first" },
      { start: 10, end: 10, word: "last" },
    ]);
    expect(result.words).toEqual([
      { startSeconds: 0, endSeconds: 0.001, word: "first" },
      { startSeconds: 9.999, endSeconds: 10, word: "last" },
    ]);
    expect(repairs.map((repair) => repair.fieldPath)).toEqual(["words[0].end", "words[1].end"]);
  });

  it("drops the timing of an inverted word and reports it", () => {
    const { result, repairs } = parse([
      { start: 1, end: 1.5, word: "hello" },
      { start: 3, end: 2, word: "there" },
    ]);
    expect(result.words).toEqual([{ startSeconds: 1, endSeconds: 1.5, word: "hello" }]);
    expect(repairs).toEqual([{ fieldPath: "words[1].end", startSeconds: 3, endSeconds: 2 }]);
  });

  it("still rejects a word past the audio bound", () => {
    expect(() => parse([{ start: 10, end: 10.5, word: "late" }])).toThrow("provider word timing exceeded bound");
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
