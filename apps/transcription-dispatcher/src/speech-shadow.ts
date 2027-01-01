import { OpusDecoder } from "opus-decoder";
import { readOggSpeech, type Span } from "./ogg-speech-audio.js";
import type { ProviderResult, ProviderWord } from "./provider-types.js";
import { CHUNK_SAMPLES, DETECTOR_RATE, SpeechDetector } from "./speech-detector.js";
import { heldNotes, voicePitch } from "./steady-voice.js";

const TICKS_PER_SAMPLE = 48_000 / DETECTOR_RATE;
const CHUNK_SECONDS = CHUNK_SAMPLES / DETECTOR_RATE;
// Sound this close to a wanted chunk is kept too, so a word's soft start and end stay.
const MARGIN_CHUNKS = 10;
const WIDE_MARGIN_CHUNKS = 31;
/** A chunk is wanted for sounding like talking, for a held note (recitation), or for being nearly as loud as the talking around it. */
interface Rule {
  name: string;
  talking: number;
  note: number;
  /** How many dB below the batch's talking still count as loud. */
  loud?: number;
  margin?: number;
}
// The first lost 0.24% of a day's words, mostly whole lines of Arabic. The others each loosen one thing, to see which one keeps those.
const RULES: readonly Rule[] = [
  { name: "15_note80", talking: 0.15, note: 0.8 },
  { name: "05_note80", talking: 0.05, note: 0.8 },
  { name: "15_note60", talking: 0.15, note: 0.6 },
  { name: "loud15", talking: 0.15, note: 0.8, loud: 15 },
  { name: "loud25", talking: 0.15, note: 0.8, loud: 25 },
  { name: "wide", talking: 0.05, note: 0.6, margin: WIDE_MARGIN_CHUNKS },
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
  const levels = loudness(pcm);
  const talkingLevel = median(levels.filter((_, index) => probabilities[index]! >= 0.5));
  const words = result.words ?? [];
  const sentMs = Math.round(playableTicks / 48);
  const fields: Record<string, string | number> = { sent_ms: sentMs, words: words.length, ...wordsByScript(words) };
  const chunkOf = (word: ProviderWord) => Math.floor(packedSeconds((word.startSeconds + word.endSeconds) / 2, spans) / CHUNK_SECONDS);
  for (const { name, talking, note, loud, margin } of RULES) {
    const notes = heldNotes(pitch, note);
    const floor = loud === undefined || talkingLevel === undefined ? Infinity : talkingLevel - loud;
    const kept = withMargin(
      probabilities.map((probability, index) => (probability >= talking || notes[index] === 1 || levels[index]! >= floor ? 1 : 0)),
      margin ?? MARGIN_CHUNKS,
    );
    const lost = words.filter((word) => kept[chunkOf(word)] !== 1);
    fields[`kept_ms_${name}`] = Math.min(sentMs, Math.round(kept.reduce((sum, keep) => sum + keep, 0) * CHUNK_SECONDS * 1_000));
    fields[`lost_words_${name}`] = lost.length;
    if (name !== RULES[0]!.name) continue;
    // Where they are in the microphone's sound, so a lost word can be looked up in the finished transcript, and why the
    // rule missed each: its chance of being talking, its pitch, and its level against the batch's talking, in dB.
    const listed = lost.slice(0, MAX_LISTED_WORDS);
    const each = (value: (chunk: number, word: ProviderWord) => number | string) => listed.map((word) => value(chunkOf(word), word)).join(" ");
    fields.lost_at_ms = each((_, word) => Math.round(word.startSeconds * 1_000));
    fields.lost_talking = each((chunk) => probabilities[chunk]?.toFixed(2) ?? "-");
    fields.lost_pitch = each((chunk) => pitch[chunk]?.toFixed(2) ?? "-");
    fields.lost_level = each((chunk) => (talkingLevel === undefined ? "-" : Math.round(levels[chunk]! - talkingLevel)));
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

/** Each chunk's level in dB. */
function loudness(pcm: Float32Array): Float32Array {
  const levels = new Float32Array(Math.ceil(pcm.length / CHUNK_SAMPLES));
  for (let chunk = 0; chunk < levels.length; chunk++) {
    const samples = pcm.subarray(chunk * CHUNK_SAMPLES, (chunk + 1) * CHUNK_SAMPLES);
    levels[chunk] = 10 * Math.log10(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length + 1e-10);
  }
  return levels;
}

function median(values: Float32Array): number | undefined {
  return Float32Array.from(values).sort()[Math.floor(values.length / 2)];
}

/** 1 for each chunk within the margin of one that is wanted. */
function withMargin(wanted: Float32Array, margin: number): Uint8Array {
  const kept = new Uint8Array(wanted.length);
  wanted.forEach((want, index) => {
    if (want === 1) kept.fill(1, Math.max(0, index - margin), index + margin + 1);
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
