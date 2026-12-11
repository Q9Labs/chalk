import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { GtcrnProcessor, loadGtcrnModule, type GtcrnModule } from "@sapphi-red/gtcrn-wasm";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDeviceCapability } from "../../device-tier/device-tier";
import { setDeviceCapability } from "../../device-tier/shared";
import { SuppressorCore, type FrameEngine } from "./suppressor-core";
import { configureNoiseSuppression, getNoiseSuppression, microphoneConstraints, processMicrophoneStream, setNoiseSuppression } from "./index";

const RATE = 48_000;
const QUANTUM = 128;
let gtcrn: GtcrnModule;

beforeAll(async () => {
  const require = createRequire(import.meta.url);
  gtcrn = await loadGtcrnModule({ wasmBinary: readFileSync(require.resolve("@sapphi-red/gtcrn-wasm/gtcrn.wasm")) });
});

function engine(): FrameEngine {
  const processor = new GtcrnProcessor(gtcrn, { sampleRate: RATE });
  return { frameSize: processor.frameSize, process: (frame) => processor.process(frame), destroy: () => processor.destroy() };
}

/** Runs a signal through the core in render quanta, as the AudioWorklet does. */
function render(core: SuppressorCore, input: Float32Array, at?: (quantum: number) => void): Float32Array {
  const output = new Float32Array(input.length);
  for (let offset = 0, quantum = 0; offset + QUANTUM <= input.length; offset += QUANTUM, quantum++) {
    at?.(quantum);
    core.process(input.subarray(offset, offset + QUANTUM), output.subarray(offset, offset + QUANTUM));
  }
  return output;
}

let seed = 7;
const random = () => ((seed = (seed * 1_664_525 + 1_013_904_223) >>> 0) / 2 ** 32) * 2 - 1;
const rms = (signal: Float32Array, from = 0, to = signal.length) => {
  let sum = 0;
  for (let i = from; i < to; i++) sum += signal[i]! * signal[i]!;
  return Math.sqrt(sum / (to - from));
};

/** Voiced syllables from a source-filter model: a glottal pulse train with a moving pitch through three vowel formants. */
function speech(seconds: number): Float32Array {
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
function fan(length: number): Float32Array {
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

/** Scale-invariant signal-to-distortion ratio of `estimate` against `reference`, in dB. */
function siSdr(estimate: Float32Array, reference: Float32Array): number {
  let dot = 0;
  let energy = 0;
  for (let i = 0; i < reference.length; i++) {
    dot += estimate[i]! * reference[i]!;
    energy += reference[i]! * reference[i]!;
  }
  const scale = dot / energy;
  let target = 0;
  let error = 0;
  for (let i = 0; i < reference.length; i++) {
    const projected = scale * reference[i]!;
    target += projected * projected;
    error += (estimate[i]! - projected) ** 2;
  }
  return 10 * Math.log10(target / error);
}

/** The model's delay, found where its output best lines up with the clean speech. */
function delayOf(output: Float32Array, clean: Float32Array): number {
  let best = -Infinity;
  let delay = 0;
  for (let lag = 0; lag < 3_000; lag++) {
    let sum = 0;
    for (let i = RATE; i < 3 * RATE; i += 3) sum += output[i + lag]! * clean[i]!;
    if (sum > best) [best, delay] = [sum, lag];
  }
  return delay;
}

describe("GTCRN through the AudioWorklet core", () => {
  it("removes steady fan noise and keeps synthetic speech, measured at 5 dB input SNR", () => {
    const clean = speech(4);
    const noise = fan(clean.length);
    const scale = rms(clean) / rms(noise) / 10 ** (5 / 20);
    for (let i = 0; i < noise.length; i++) noise[i]! *= scale;
    const noisy = clean.map((sample, i) => sample + noise[i]!);

    const core = new SuppressorCore({ clock: () => performance.now(), sampleRate: RATE });
    core.use(engine());
    const denoised = render(core, noisy);
    const fanOnly = new SuppressorCore({ clock: () => performance.now(), sampleRate: RATE });
    fanOnly.use(engine());
    const residual = render(fanOnly, noise);

    const delay = delayOf(denoised, clean);
    const from = RATE / 2;
    const to = clean.length - RATE / 2;
    const before = siSdr(noisy.subarray(from, to), clean.subarray(from, to));
    const after = siSdr(denoised.subarray(from + delay, to + delay), clean.subarray(from, to));
    const fanReductionDb = 20 * Math.log10(rms(residual, RATE, to) / rms(noise, RATE, to));
    const speechLevelDb = 20 * Math.log10(rms(denoised, RATE + delay, to) / rms(clean, RATE, to - delay));

    // GTCRN's own delay plus one 768-sample frame of buffering at the 128-sample quantum.
    expect(delay).toBeLessThan(RATE * 0.04);
    expect(after - before).toBeGreaterThan(4);
    expect(fanReductionDb).toBeLessThan(-20);
    expect(Math.abs(speechLevelDb)).toBeLessThan(4);
  });

  it("toggles off and on mid-call without a dropped or clipped quantum", () => {
    const input = fan(RATE * 2).map((sample) => sample * 0.05);
    const core = new SuppressorCore({ clock: () => 0, sampleRate: RATE });
    core.use(engine());
    const quanta = input.length / QUANTUM;
    const output = render(core, input, (quantum) => {
      if (quantum === Math.floor(quanta / 3)) core.use(null);
      if (quantum === Math.floor((2 * quanta) / 3)) core.use(engine());
    });
    const offFrom = Math.floor(quanta / 3 + 2) * QUANTUM;
    const offTo = Math.floor((2 * quanta) / 3) * QUANTUM;
    // Bypassed: the signal itself, sample for sample.
    expect(Array.from(output.subarray(offFrom, offTo))).toEqual(Array.from(input.subarray(offFrom, offTo)));
    // Every quantum carries signal and none jumps beyond the input's own range.
    const peak = input.reduce((max, sample) => Math.max(max, Math.abs(sample)), 0);
    expect(output.subarray(RATE / 4).reduce((max, sample) => Math.max(max, Math.abs(sample)), 0)).toBeLessThanOrEqual(peak * 1.5);
    expect(rms(output, (2 * quanta * QUANTUM) / 3 + RATE / 4)).toBeLessThan(rms(input) / 3);
  });

  it("reports engine time over real time each half second for the downgrade watchdog", () => {
    let now = 0;
    const slow: FrameEngine = {
      frameSize: 768,
      process: (frame) => {
        now += 12;
        return frame;
      },
      destroy: () => {},
    };
    const core = new SuppressorCore({ clock: () => now, sampleRate: RATE, reportEveryQuanta: 60 });
    core.use(slow);
    const loads: number[] = [];
    for (let i = 0; i < 120; i++) {
      const load = core.process(new Float32Array(QUANTUM), new Float32Array(QUANTUM));
      if (load !== undefined) loads.push(load);
    }
    // 768-sample frames take 12 ms against a 16 ms budget.
    expect(loads).toHaveLength(2);
    expect(loads[1]).toBeCloseTo(0.75, 2);
  });
});

describe("the capture boundary", () => {
  afterEach(() => {
    setDeviceCapability(undefined);
    vi.unstubAllGlobals();
  });

  function microphone() {
    const constraints: MediaTrackConstraints[] = [];
    const track = {
      kind: "audio",
      readyState: "live",
      getConstraints: () => ({ deviceId: "mic-1" }),
      applyConstraints: async (next: MediaTrackConstraints) => void constraints.push(next),
      addEventListener: () => {},
      stop: () => {},
    } as unknown as MediaStreamTrack;
    const stream = { getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream;
    return { track, stream, constraints };
  }

  it("captures with echo cancellation and gain control kept on and the user's suppression choice", async () => {
    expect(microphoneConstraints(true)).toEqual({ echoCancellation: true, autoGainControl: true, noiseSuppression: true });
    await setNoiseSuppression(false);
    expect(microphoneConstraints({ deviceId: { exact: "mic-1" } })).toEqual({ echoCancellation: true, autoGainControl: true, deviceId: { exact: "mic-1" }, noiseSuppression: false });
    expect(microphoneConstraints(false)).toBe(false);
    await setNoiseSuppression(true);
  });

  it("keeps the browser suppressor and the raw track when the pipeline fails, and switches it live", async () => {
    setDeviceCapability(createDeviceCapability({ hints: { cores: 10, memoryGb: 16, mobile: false, wasmSimd: true }, appVersion: "test" }));
    vi.stubGlobal("AudioWorkletNode", class {});
    configureNoiseSuppression({ workletUrl: "/worklet.js", gtcrnWasmUrl: "/gtcrn.wasm" });
    const { stream, constraints } = microphone();
    const result = await processMicrophoneStream(stream, undefined, () => Promise.reject(new Error("CSP blocked the chunk")));
    expect(result).toBe(stream);
    expect(getNoiseSuppression()).toMatchObject({ enabled: true, engine: "browser_dsp" });
    await setNoiseSuppression(false);
    expect(constraints.at(-1)).toEqual({ deviceId: "mic-1", noiseSuppression: false });
    expect(getNoiseSuppression().engine).toBe("off");
    await setNoiseSuppression(true);
    expect(constraints.at(-1)).toEqual({ deviceId: "mic-1", noiseSuppression: true });
    expect(getNoiseSuppression().engine).toBe("browser_dsp");
  });

  it("never builds an AudioContext or downloads the model on a low tier device, with suppression off, or without AudioWorklet", async () => {
    configureNoiseSuppression({ workletUrl: "/worklet.js", gtcrnWasmUrl: "/gtcrn.wasm" });
    let loads = 0;
    const load = () => {
      loads++;
      return import("./pipeline");
    };
    // Node has no AudioContext or fetch of these URLs: reaching either would throw and report a fallback.
    vi.stubGlobal("AudioWorkletNode", class {});
    setDeviceCapability(createDeviceCapability({ hints: { cores: 2, mobile: true }, appVersion: "test" }));
    const low = microphone();
    expect(await processMicrophoneStream(low.stream, undefined, load)).toBe(low.stream);
    expect(getNoiseSuppression()).toEqual({ enabled: true, engine: "browser_dsp", tier: "low" });
    expect(loads).toBe(1);
    setDeviceCapability(createDeviceCapability({ hints: { cores: 10, mobile: false }, appVersion: "test" }));
    await setNoiseSuppression(false);
    await processMicrophoneStream(microphone().stream, undefined, load);
    await setNoiseSuppression(true);
    vi.stubGlobal("AudioWorkletNode", undefined);
    await processMicrophoneStream(microphone().stream, undefined, load);
    expect(loads).toBe(1);
  });

  it("stops every captured track when the caller leaves during setup, whether setup fails or finishes", async () => {
    configureNoiseSuppression({ workletUrl: "/worklet.js", gtcrnWasmUrl: "/gtcrn.wasm" });
    vi.stubGlobal("AudioWorkletNode", class {});
    const captured = () => {
      const tracks = ["audio", "video"].map((kind) => {
        const track = { kind, readyState: "live", getConstraints: () => ({}), applyConstraints: async () => {}, addEventListener: () => {}, stop: () => void (track.readyState = "ended") };
        return track;
      });
      const stream = { getAudioTracks: () => tracks.filter((track) => track.kind === "audio"), getTracks: () => tracks } as unknown as MediaStream;
      return { tracks, stream };
    };
    for (const finishes of [false, true]) {
      const leave = new AbortController();
      const { tracks, stream } = captured();
      const load = async () =>
        ({
          createSuppressedMicrophone: async () => {
            leave.abort();
            if (!finishes) throw new Error("AudioContext closed");
            return { track: { stop: () => {} }, setEnabled: async () => {} };
          },
        }) as unknown as typeof import("./pipeline");
      await expect(processMicrophoneStream(stream, leave.signal, load)).rejects.toThrow();
      expect(tracks.map((track) => track.readyState)).toEqual(["ended", "ended"]);
    }
  });
});
