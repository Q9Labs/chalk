import { OpusDecoder } from "opus-decoder";
import { readOggSpeech, type Span } from "./ogg-speech-audio.js";
import type { ProviderResult, ProviderWord } from "./provider-types.js";
import { CHUNK_SAMPLES, DETECTOR_RATE, SpeechDetector } from "./speech-detector.js";
import { heldNotes, voicePitch } from "./steady-voice.js";

const TICKS_PER_SAMPLE = 48_000 / DETECTOR_RATE;
const CHUNK_SECONDS = CHUNK_SAMPLES / DETECTOR_RATE;
// Sound this close to a talking chunk is kept too, so a word's soft start and end stay.
const MARGIN_CHUNKS = 10;
// From strict to generous. The last two also keep held notes, so recitation survives. A day of real classes decides.
const RULES: ReadonlyArray<{ name: string; talking: number; note?: number }> = [
  { name: "50", talking: 0.5 },
  { name: "30", talking: 0.3 },
  { name: "15", talking: 0.15 },
  { name: "15_note90", talking: 0.15, note: 0.9 },
  { name: "15_note80", talking: 0.15, note: 0.8 },
];
const MAX_LISTED_WORDS = 12;

let detector: SpeechDetector | undefined;

/**
 * Says what a batch would have cost and lost had only talking been sent, without changing what is sent: the time kept and
 * the words outside it under each rule, and the scripts the words are in. Counts and times only, never a word.
 */
export async function measureSpeech(audio: Uint8Array, maxSeconds: number, result: ProviderResult): Promise<Record<string, string | number>> {
  const startedAt = performance.now();
  const { audioPackets, preSkipTicks, playableTicks, spans } = readOggSpeech(audio, maxSeconds);
  const pcm = await decode(audioPackets, preSkipTicks, playableTicks);
  detector ??= SpeechDetector.load();
  const probabilities = detector.probabilities(pcm);
  const pitch = voicePitch(pcm);
  const words = result.words ?? [];
  const sentMs = Math.round(playableTicks / 48);
  const fields: Record<string, string | number> = { sent_ms: sentMs, words: words.length, ...wordsByScript(words) };
  for (const { name, talking, note } of RULES) {
    const notes = note === undefined ? undefined : heldNotes(pitch, note);
    const kept = withMargin(probabilities.map((probability, index) => (probability >= talking || notes?.[index] === 1 ? 1 : 0)));
    const lost = words.filter((word) => kept[Math.floor(packedSeconds((word.startSeconds + word.endSeconds) / 2, spans) / CHUNK_SECONDS)] !== 1);
    fields[`kept_ms_${name}`] = Math.min(sentMs, Math.round(kept.reduce((sum, keep) => sum + keep, 0) * CHUNK_SECONDS * 1_000));
    fields[`lost_words_${name}`] = lost.length;
    // Where they are in the microphone's sound, so a lost word can be looked up in the finished transcript.
    fields[`lost_at_ms_${name}`] = lost
      .slice(0, MAX_LISTED_WORDS)
      .map((word) => Math.round(word.startSeconds * 1_000))
      .join(" ");
  }
  return { ...fields, took_ms: Math.round(performance.now() - startedAt) };
}

async function decode(packets: Uint8Array[], preSkipTicks: number, playableTicks: number): Promise<Float32Array> {
  const decoder = new OpusDecoder({ channels: 1, sampleRate: DETECTOR_RATE });
  try {
    await decoder.ready;
    const { channelData, errors } = decoder.decodeFrames(packets);
    if (errors.length > 0) throw new Error("Opus packets did not decode");
    const start = Math.round(preSkipTicks / TICKS_PER_SAMPLE);
    return channelData[0]!.subarray(start, start + Math.round(playableTicks / TICKS_PER_SAMPLE));
  } finally {
    decoder.free();
  }
}

/** 1 for each chunk within the margin of one that is wanted. */
function withMargin(wanted: Float32Array): Uint8Array {
  const kept = new Uint8Array(wanted.length);
  wanted.forEach((want, index) => {
    if (want === 1) kept.fill(1, Math.max(0, index - MARGIN_CHUNKS), index + MARGIN_CHUNKS + 1);
  });
  return kept;
}

/** Where a moment of the microphone's sound lies in the packed batch, the way back from SpeechBatch.sourceSeconds. */
function packedSeconds(sourceSeconds: number, spans: Span[]): number {
  const ticks = sourceSeconds * 48_000;
  const span = spans.filter((candidate) => candidate.sourceStart <= ticks).at(-1) ?? spans[0]!;
  return (span.packedStart + Math.min(Math.max(ticks, span.sourceStart), span.sourceEnd - 1) - span.sourceStart) / 48_000;
}

function wordsByScript(words: ProviderWord[]): Record<string, number> {
  const count = (script: RegExp) => words.filter((word) => script.test(word.word)).length;
  return { latin_words: count(/\p{Script=Latin}/u), arabic_words: count(/\p{Script=Arabic}/u), devanagari_words: count(/\p{Script=Devanagari}/u) };
}
