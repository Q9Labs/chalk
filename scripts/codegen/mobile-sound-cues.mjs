// Renders the React Native call sounds by playing each cue through the web player itself against a
// recording AudioContext, then synthesizing what it scheduled. The web player stays the only definition
// of the sounds and carries no extra code for mobile. Without --write it checks the checked-in assets
// byte for byte.
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createSoundPlayer, SNAPSHOT_SOUND_CUES } from "../../sdks/typescript/react/src/internal/sound-cues.ts";

export const SAMPLE_RATE = 22050;
const assets = new URL("../../sdks/typescript/react-native/src/sounds/assets/", import.meta.url);

/** Every cue the web player can play: the ones a snapshot change raises, plus a failed action's. */
export const CUES = [...SNAPSHOT_SOUND_CUES, "error"];

/** WebAudio's ramps, each `progress` of the way from `from` to `to`. */
const RAMPS = { linear: (from, to, progress) => from + (to - from) * progress, exponential: (from, to, progress) => from * (to / from) ** progress };

/** An AudioParam that keeps its automation events and reads them back as WebAudio does. */
class Param {
  events = [];
  constructor(value) {
    this.value = value;
  }
  setValueAtTime(value, time) {
    this.events.push({ kind: "set", value, time });
    return this;
  }
  linearRampToValueAtTime(value, time) {
    this.events.push({ kind: "linear", value, time });
    return this;
  }
  exponentialRampToValueAtTime(value, time) {
    this.events.push({ kind: "exponential", value, time });
    return this;
  }
  /** Events arrive in time order. A ramp runs from the previous event's time and value to its own; a set holds until its time. */
  at(t) {
    const settled = this.events.filter((event) => event.time <= t);
    const { value, time } = settled.at(-1) ?? { value: this.value, time: 0 };
    const next = this.events[settled.length];
    return next && next.kind !== "set" ? RAMPS[next.kind](value, next.value, (t - time) / (next.time - time)) : value;
  }
}

/** A node keeps what it connects to, and `connect` returns the next node so the player's chains work. */
function node(fields) {
  const self = { ...fields, connect: (next) => ((self.next = next), next), disconnect() {} };
  return self;
}

/** The AudioContext the player creates: already running, it keeps every oscillator and noise burst it is asked for. */
class RecordingContext {
  state = "running";
  currentTime = 0;
  sampleRate = SAMPLE_RATE;
  destination = node({});
  oscillators = [];
  sources = [];
  createOscillator() {
    const oscillator = node({ type: "sine", frequency: new Param(440) });
    oscillator.start = (time) => (oscillator.startTime = time);
    oscillator.stop = (time) => (oscillator.stopTime = time);
    this.oscillators.push(oscillator);
    return oscillator;
  }
  createGain() {
    return node({ gain: new Param(1) });
  }
  createBiquadFilter() {
    return node({ type: "lowpass", frequency: new Param(350) });
  }
  createBuffer(_channels, length) {
    const data = new Float32Array(length);
    return { length, getChannelData: () => data };
  }
  createBufferSource() {
    const source = node({ buffer: null });
    source.start = (time) => (source.startTime = time);
    this.sources.push(source);
    return source;
  }
  close() {}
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

/** What the web player schedules for one cue. */
function record(cue) {
  const context = new RecordingContext();
  const { AudioContext: original } = globalThis;
  const random = Math.random;
  globalThis.AudioContext = function AudioContext() {
    return context;
  };
  Math.random = noise(0xc4a1c);
  try {
    const player = createSoundPlayer();
    player.play(cue);
    player.dispose();
  } finally {
    globalThis.AudioContext = original;
    Math.random = random;
  }
  if (context.oscillators.length === 0 && context.sources.length === 0) throw new Error(`The web player scheduled nothing for ${cue}`);
  return context;
}

/** WebAudio's triangle is the odd-harmonic sine series; summing only harmonics below Nyquist keeps it band-limited like the browser's. */
function wave(kind, phase, frequency) {
  if (kind === "sine") return Math.sin(phase);
  let sum = 0;
  for (let n = 1, sign = 1; n * frequency < SAMPLE_RATE / 2; n += 2, sign = -sign) sum += (sign * Math.sin(n * phase)) / (n * n);
  return (8 / Math.PI ** 2) * sum;
}

function addOscillator(out, { type, frequency, next: { gain }, startTime, stopTime }) {
  const start = Math.round(startTime * SAMPLE_RATE);
  const length = Math.round((stopTime - startTime) * SAMPLE_RATE);
  let phase = 0;
  for (let i = 0; i < length; i++) {
    const t = startTime + i / SAMPLE_RATE;
    const f = frequency.at(t);
    out[start + i] += gain.at(t) * wave(type, phase, f);
    phase += (2 * Math.PI * f) / SAMPLE_RATE;
  }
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

/** A noise burst: buffer, then low-pass filter, then gain. */
function addNoise(out, { buffer, startTime, next: filter }) {
  const start = Math.round(startTime * SAMPLE_RATE);
  // The filter keeps ringing after the buffer ends, so render its tail into silence.
  const filtered = lowpass(Float64Array.of(...buffer.getChannelData(0), ...new Float64Array(buffer.length)), filter.frequency.value);
  for (let i = 0; i < filtered.length; i++) out[start + i] += filter.next.gain.value * filtered[i];
}

/** Mono samples in -1..1 for one cue. */
export function renderCue(cue) {
  const { oscillators, sources } = record(cue);
  const end = Math.max(...oscillators.map((oscillator) => oscillator.stopTime), ...sources.map((source) => source.startTime + (2 * source.buffer.length) / SAMPLE_RATE));
  const out = new Float64Array(Math.ceil(end * SAMPLE_RATE) + 1);
  for (const source of sources) addNoise(out, source);
  for (const oscillator of oscillators) addOscillator(out, oscillator);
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

if (import.meta.main) {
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
    else problems.push(`${name} has no cue in the web player`);
  }
  if (problems.length > 0) throw new Error(`${problems.join("\n")}\nRun pnpm run regen.`);
}
