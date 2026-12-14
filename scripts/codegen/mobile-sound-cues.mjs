// Renders the React Native call sounds from the web cue table, so mobile plays exactly what the
// web player synthesizes. Without --write it checks the checked-in assets byte for byte.
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { SOUND_CUE_NOTES, THUD, TONE_ATTACK_SECONDS, TONE_FLOOR, TONE_TAIL_SECONDS } from "../../sdks/typescript/react/src/internal/sound-cue-notes.ts";

export const SAMPLE_RATE = 22050;
const assets = new URL("../../sdks/typescript/react-native/src/sounds/assets/", import.meta.url);

/** WebAudio's gain envelope for one tone at time `t` after the note starts. */
function envelope(t, duration, volume) {
  if (t < TONE_ATTACK_SECONDS) return (volume * t) / TONE_ATTACK_SECONDS;
  if (t < duration) return volume * (TONE_FLOOR / volume) ** ((t - TONE_ATTACK_SECONDS) / (duration - TONE_ATTACK_SECONDS));
  return TONE_FLOOR;
}

/** WebAudio's triangle is the odd-harmonic sine series; summing only harmonics below Nyquist keeps it band-limited like the browser's. */
function wave(kind, phase, frequency) {
  if (kind === "sine") return Math.sin(phase);
  let sum = 0;
  for (let n = 1, sign = 1; n * frequency < SAMPLE_RATE / 2; n += 2, sign = -sign) sum += (sign * Math.sin(n * phase)) / (n * n);
  return (8 / Math.PI ** 2) * sum;
}

function addTone(out, { offset, frequency, duration, volume, wave: kind, to }) {
  const start = Math.round(offset * SAMPLE_RATE);
  const length = Math.round((duration + TONE_TAIL_SECONDS) * SAMPLE_RATE);
  let phase = 0;
  for (let i = 0; i < length; i++) {
    const t = i / SAMPLE_RATE;
    const f = to ? frequency * (to / frequency) ** Math.min(t / duration, 1) : frequency;
    out[start + i] += envelope(t, duration, volume) * wave(kind, phase, f);
    phase += (2 * Math.PI * f) / SAMPLE_RATE;
  }
}

/** A fixed seed replaces the browser's Math.random so every render is identical. */
function noise(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = Math.imul(state ^ (state >>> 15), 1 | state);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** WebAudio's lowpass biquad with its default Q of 1 dB. */
function lowpass(input, cutoff) {
  const w0 = (2 * Math.PI * cutoff) / SAMPLE_RATE;
  const alpha = Math.sin(w0) / (2 * 10 ** (1 / 20));
  const cos = Math.cos(w0);
  const a0 = 1 + alpha;
  const [b0, b1, b2, a1, a2] = [(1 - cos) / 2 / a0, (1 - cos) / a0, (1 - cos) / 2 / a0, (-2 * cos) / a0, (1 - alpha) / a0];
  const output = new Float64Array(input.length);
  let x1 = 0,
    x2 = 0,
    y1 = 0,
    y2 = 0;
  for (let i = 0; i < input.length; i++) {
    const y = b0 * input[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    [x2, x1, y2, y1] = [x1, input[i], y1, y];
    output[i] = y;
  }
  return output;
}

function addThud(out, { offset }, random) {
  const start = Math.round(offset * SAMPLE_RATE);
  const length = Math.round(SAMPLE_RATE * THUD.noiseSeconds);
  const raw = Float64Array.from({ length }, (_, i) => (random() * 2 - 1) * (1 - i / length) ** THUD.noiseDecayPower);
  // The filter keeps ringing after the buffer ends, so render its tail into silence.
  const filtered = lowpass(Float64Array.of(...raw, ...new Float64Array(length)), THUD.lowpassHz);
  for (let i = 0; i < filtered.length; i++) out[start + i] += THUD.noiseGain * filtered[i];
  addTone(out, { offset, ...THUD.tone, wave: "sine" });
}

function noteEnd(note) {
  if (note.kind === "thud") return note.offset + Math.max(THUD.noiseSeconds * 2, THUD.tone.duration + TONE_TAIL_SECONDS);
  return note.offset + note.duration + TONE_TAIL_SECONDS;
}

/** Mono samples in -1..1 for one cue. */
export function renderCue(cue) {
  const notes = SOUND_CUE_NOTES[cue];
  const out = new Float64Array(Math.ceil(Math.max(...notes.map(noteEnd)) * SAMPLE_RATE) + 1);
  const random = noise(0xc4a1c);
  for (const note of notes) {
    if (note.kind === "thud") addThud(out, note, random);
    else addTone(out, note);
  }
  return out;
}

/** 16-bit mono PCM WAV. */
export function encodeWav(samples) {
  const data = samples.length * 2;
  const wav = Buffer.alloc(44 + data);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + data, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(SAMPLE_RATE, 24);
  wav.writeUInt32LE(SAMPLE_RATE * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(data, 40);
  for (let i = 0; i < samples.length; i++) wav.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
  return wav;
}

export const CUES = Object.keys(SOUND_CUE_NOTES);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const write = process.argv.includes("--write");
  const expected = new Map(CUES.map((cue) => [`${cue}.wav`, encodeWav(renderCue(cue))]));
  const present = (await readdir(assets)).filter((name) => name.endsWith(".wav"));
  const problems = [];
  for (const [name, wav] of expected) {
    if (write) await writeFile(new URL(name, assets), wav);
    else if (!present.includes(name) || !(await readFile(new URL(name, assets))).equals(wav)) problems.push(`${name} is stale`);
  }
  for (const name of present.filter((name) => !expected.has(name))) {
    if (write) await rm(new URL(name, assets));
    else problems.push(`${name} has no cue in sound-cue-notes.ts`);
  }
  if (problems.length > 0) throw new Error(`${problems.join("\n")}\nRun pnpm run regen.`);
}
