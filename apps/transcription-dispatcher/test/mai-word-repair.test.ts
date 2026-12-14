import { describe, expect, it } from "vitest";
import { MaiTranscribeProvider } from "../src/mai-provider.js";
import { normalizeTranscriptChunk } from "../src/normalize.js";
import { directOgg, policy } from "./ogg-fixture.js";

describe("MAI word repairs through the direct Ogg adapter", () => {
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
});
