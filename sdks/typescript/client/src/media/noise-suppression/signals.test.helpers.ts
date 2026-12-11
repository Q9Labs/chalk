/**
 * The signals noise suppression is measured on, shared by the Node test (`suppressor.test.ts`) and the
 * real-browser proof in `apps/web`, so both measure the same audio. Every generator is seeded, so the
 * same call always returns the same samples.
 */
export const RATE = 48_000;

function seeded(seed: number): () => number {
  let state = seed;
  return () => ((state = (state * 1_664_525 + 1_013_904_223) >>> 0) / 2 ** 32) * 2 - 1;
}

export function rms(signal: Float32Array, from = 0, to = signal.length): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += signal[i]! * signal[i]!;
  return Math.sqrt(sum / (to - from));
}

/** Voiced syllables from a source-filter model: a glottal pulse train with a moving pitch through three vowel formants, at 0.1 RMS. */
export function speech(seconds: number, seed = 7): Float32Array {
  const random = seeded(seed);
  const vowels = [
    [730, 1090, 2440],
    [270, 2290, 3010],
    [300, 870, 2240],
    [530, 1840, 2480],
    [570, 840, 2410],
  ] as const;
  const out = new Float32Array(RATE * seconds);
  const syllable = 0.22;
  const gap = 0.08;
  let phase = 0;
  let current = -1;
  let filters: { a1: number; a2: number; g: number; y1: number; y2: number }[] = [];
  for (let i = 0; i < out.length; i++) {
    const t = i / RATE;
    const index = Math.floor(t / (syllable + gap));
    const within = t - index * (syllable + gap);
    if (index !== current) {
      current = index;
      filters = vowels[index % vowels.length]!.map((frequency, n) => {
        const r = Math.exp((-Math.PI * [80, 100, 140][n]!) / RATE);
        return { a1: 2 * r * Math.cos((2 * Math.PI * frequency) / RATE), a2: -r * r, g: 1 - r, y1: 0, y2: 0 };
      });
    }
    phase += (120 + 25 * Math.sin(2 * Math.PI * 0.7 * t) + 10 * Math.sin(2 * Math.PI * 5 * t)) / RATE;
    let pulse = 0.02 * random();
    if (phase >= 1) {
      phase -= 1;
      pulse += 1;
    }
    const excitation = pulse * (within < syllable ? Math.sin((Math.PI * within) / syllable) ** 0.6 : 0);
    let sample = 0;
    for (const filter of filters) {
      const y = filter.g * excitation + filter.a1 * filter.y1 + filter.a2 * filter.y2;
      filter.y2 = filter.y1;
      filter.y1 = y;
      sample += y;
    }
    out[i] = sample;
  }
  const level = rms(out);
  return out.map((sample) => (sample * 0.1) / level);
}

/** A ceiling or laptop fan: steady broadband rumble, a hiss, and the motor's 120 Hz hum with a harmonic. */
export function fan(length: number, seed = 11): Float32Array {
  const random = seeded(seed);
  const out = new Float32Array(length);
  let low = 0;
  let mid = 0;
  for (let i = 0; i < length; i++) {
    const white = random();
    low += 0.05 * (white - low);
    mid += 0.3 * (white - mid);
    const t = i / RATE;
    out[i] = 1.8 * low + 0.25 * mid + 0.15 * white + 0.05 * Math.sin(2 * Math.PI * 120 * t) + 0.03 * Math.sin(2 * Math.PI * 360 * t);
  }
  return out;
}

/** Speech with fan noise scaled to `snrDb` below it, and the scaled noise on its own. */
export function speechInFan(seconds: number, snrDb: number): { readonly clean: Float32Array; readonly noise: Float32Array; readonly noisy: Float32Array } {
  const clean = speech(seconds);
  const noise = fan(clean.length);
  const scale = rms(clean) / rms(noise) / 10 ** (snrDb / 20);
  for (let i = 0; i < noise.length; i++) noise[i]! *= scale;
  return { clean, noise, noisy: clean.map((sample, i) => sample + noise[i]!) };
}

/** A mono 16-bit PCM WAV, the format Chromium's fake capture device plays. */
export function wav(samples: Float32Array, rate = RATE): Uint8Array {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) view.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, samples[i]!)) * 32_767), true);
  return bytes;
}
