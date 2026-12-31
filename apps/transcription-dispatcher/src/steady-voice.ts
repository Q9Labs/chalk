import { CHUNK_SAMPLES, DETECTOR_RATE } from "./speech-detector.js";

// Pitch survives at half the rate, for a quarter of the work.
const DECIMATION = 2;
const RATE = DETECTOR_RATE / DECIMATION;
const HOP = CHUNK_SAMPLES / DECIMATION;
const WINDOW = 400;
const SHORTEST_PERIOD = RATE / 500;
const LONGEST_PERIOD = Math.floor(RATE / 70);
// 160 ms of one held note. A knock or a click is shorter.
const HELD_CHUNKS = 5;

/**
 * How closely each chunk repeats itself at the pitch of a human voice (70 to 500 Hz), from 0 to 1. The speech detector
 * misses most of a melodic Quran recitation, whose long held notes repeat almost exactly.
 */
export function voicePitch(pcm: Float32Array): Float32Array {
  const samples = new Float32Array(Math.floor(pcm.length / DECIMATION));
  for (let index = 0; index < samples.length; index++) samples[index] = (pcm[index * DECIMATION]! + pcm[index * DECIMATION + 1]!) / 2;
  const pitch = new Float32Array(Math.ceil(pcm.length / CHUNK_SAMPLES));
  for (let chunk = 0; chunk < pitch.length; chunk++) {
    const start = Math.max(0, chunk * HOP - HOP / 2);
    const end = start + WINDOW + LONGEST_PERIOD + 1;
    if (end <= samples.length) pitch[chunk] = strongestRepeat(samples.subarray(start, end));
  }
  return pitch;
}

function strongestRepeat(samples: Float32Array): number {
  const energy = product(samples, 0, 0);
  let shifted = product(samples, SHORTEST_PERIOD, SHORTEST_PERIOD);
  let strongest = 0;
  for (let period = SHORTEST_PERIOD; period <= LONGEST_PERIOD; period++) {
    const scale = Math.sqrt(energy * shifted);
    if (scale > 1e-9) strongest = Math.max(strongest, product(samples, 0, period) / scale);
    shifted += samples[period + WINDOW]! ** 2 - samples[period]! ** 2;
  }
  return strongest;
}

function product(samples: Float32Array, left: number, right: number): number {
  let sum = 0;
  for (let index = 0; index < WINDOW; index++) sum += samples[left + index]! * samples[right + index]!;
  return sum;
}

/** 1 for each chunk inside a note held for at least 160 ms. */
export function heldNotes(pitch: Float32Array, threshold: number): Uint8Array {
  const held = new Uint8Array(pitch.length);
  let start = 0;
  for (let index = 0; index <= pitch.length; index++) {
    if (index < pitch.length && pitch[index]! >= threshold) continue;
    if (index - start >= HELD_CHUNKS) held.fill(1, start, index);
    start = index + 1;
  }
  return held;
}
