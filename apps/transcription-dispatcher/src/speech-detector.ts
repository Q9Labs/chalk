import { readFileSync } from "node:fs";

/**
 * Silero VAD v6.2, 16 kHz: how likely each 32 ms of sound is a person talking.
 * silero-vad.bin is the float32 weights of silero_vad_16k_op15.onnx in the order read below, without its STFT
 * matrix, which is a plain Hann-windowed FFT. Copyright (c) 2020-present Silero Team, MIT License,
 * https://github.com/snakers4/silero-vad.
 */
export const DETECTOR_RATE = 16_000;
export const CHUNK_SAMPLES = 512;

const CONTEXT = 64;
const WINDOW = 256;
const HOP = 128;
const BINS = 129;
const HIDDEN = 128;
const LAYERS = [
  { inputs: BINS, outputs: 128, stride: 1 },
  { inputs: 128, outputs: 64, stride: 2 },
  { inputs: 64, outputs: 64, stride: 2 },
  { inputs: 64, outputs: 128, stride: 1 },
] as const;

interface Layer {
  inputs: number;
  outputs: number;
  stride: number;
  weights: Float32Array;
  bias: Float32Array;
}

export class SpeechDetector {
  private readonly layers: Layer[];
  private readonly inputWeights: Float32Array;
  private readonly hiddenWeights: Float32Array;
  private readonly gateBias: Float32Array;
  private readonly outputWeights: Float32Array;
  private readonly outputBias: number;

  constructor(file: Uint8Array) {
    const values = new Float32Array(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength));
    let offset = 0;
    const take = (length: number) => values.subarray(offset, (offset += length));
    this.layers = LAYERS.map((layer) => ({ ...layer, weights: take(layer.outputs * layer.inputs * 3), bias: take(layer.outputs) }));
    this.inputWeights = take(4 * HIDDEN * HIDDEN);
    this.hiddenWeights = take(4 * HIDDEN * HIDDEN);
    const inputBias = take(4 * HIDDEN);
    const hiddenBias = take(4 * HIDDEN);
    this.gateBias = inputBias.map((value, index) => value + hiddenBias[index]!);
    this.outputWeights = take(HIDDEN);
    this.outputBias = take(1)[0]!;
    if (offset !== values.length) throw new Error("speech detector weights have the wrong size");
  }

  static load(): SpeechDetector {
    return new SpeechDetector(readFileSync(new URL("./silero-vad.bin", import.meta.url)));
  }

  /** One probability per CHUNK_SAMPLES of mono 16 kHz sound; the last chunk is filled up with silence. */
  probabilities(pcm: Float32Array): Float32Array {
    const chunks = Math.ceil(pcm.length / CHUNK_SAMPLES);
    const probabilities = new Float32Array(chunks);
    const hidden = new Float32Array(HIDDEN);
    const cell = new Float32Array(HIDDEN);
    // The end of the previous chunk, the chunk, and the chunk's end mirrored.
    const input = new Float32Array(CONTEXT + CHUNK_SAMPLES + CONTEXT);
    const mirror = CONTEXT + CHUNK_SAMPLES;
    for (let chunk = 0; chunk < chunks; chunk++) {
      input.copyWithin(0, CHUNK_SAMPLES, mirror);
      input.fill(0, CONTEXT);
      input.set(pcm.subarray(chunk * CHUNK_SAMPLES, (chunk + 1) * CHUNK_SAMPLES), CONTEXT);
      for (let index = 0; index < CONTEXT; index++) input[mirror + index] = input[mirror - 2 - index]!;
      let frames = magnitudes(input);
      for (const layer of this.layers) frames = convolve(frames, layer);
      this.step(frames, hidden, cell);
      let score = this.outputBias;
      for (let index = 0; index < HIDDEN; index++) score += Math.max(0, hidden[index]!) * this.outputWeights[index]!;
      probabilities[chunk] = sigmoid(score);
    }
    return probabilities;
  }

  /** One step of the LSTM that remembers what came before. */
  private step(input: Float32Array, hidden: Float32Array, cell: Float32Array): void {
    const gates = new Float32Array(4 * HIDDEN);
    for (let gate = 0; gate < gates.length; gate++) {
      const row = gate * HIDDEN;
      let sum = this.gateBias[gate]!;
      for (let index = 0; index < HIDDEN; index++) sum += this.inputWeights[row + index]! * input[index]! + this.hiddenWeights[row + index]! * hidden[index]!;
      gates[gate] = sum;
    }
    for (let index = 0; index < HIDDEN; index++) {
      cell[index] = sigmoid(gates[HIDDEN + index]!) * cell[index]! + sigmoid(gates[index]!) * Math.tanh(gates[2 * HIDDEN + index]!);
      hidden[index] = sigmoid(gates[3 * HIDDEN + index]!) * Math.tanh(cell[index]!);
    }
  }
}

function sigmoid(value: number): number {
  return 1 / (1 + Math.exp(-value));
}

/** A width-3 convolution with ReLU over rows of `inputs` values, one row per moment. */
function convolve(rows: Float32Array, { inputs, outputs, stride, weights, bias }: Layer): Float32Array {
  const moments = rows.length / inputs;
  const result = new Float32Array((Math.floor((moments - 1) / stride) + 1) * outputs);
  for (let target = 0, center = 0; target < result.length; target += outputs, center += stride) {
    const first = center === 0 ? 1 : 0;
    const last = center + 1 < moments ? 2 : 1;
    const start = (center - 1) * inputs;
    for (let output = 0; output < outputs; output++) {
      let sum = bias[output]!;
      let weight = output * inputs * 3;
      for (let index = 0; index < inputs; index++, weight += 3) {
        for (let tap = first; tap <= last; tap++) sum += weights[weight + tap]! * rows[start + tap * inputs + index]!;
      }
      if (sum > 0) result[target + output] = sum;
    }
  }
  return result;
}

const HANN = Float64Array.from({ length: WINDOW }, (_, index) => 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / WINDOW));
const COSINE = Float64Array.from({ length: WINDOW / 2 }, (_, index) => Math.cos((2 * Math.PI * index) / WINDOW));
const SINE = Float64Array.from({ length: WINDOW / 2 }, (_, index) => Math.sin((2 * Math.PI * index) / WINDOW));
const REVERSED = Uint8Array.from({ length: WINDOW }, (_, index) => Number.parseInt(index.toString(2).padStart(8, "0").split("").reverse().join(""), 2));

/** The loudness of each frequency, one row of BINS per HOP samples. */
function magnitudes(input: Float32Array): Float32Array {
  const rows = (input.length - WINDOW) / HOP + 1;
  const result = new Float32Array(rows * BINS);
  const real = new Float64Array(WINDOW);
  const imaginary = new Float64Array(WINDOW);
  for (let row = 0; row < rows; row++) {
    for (let index = 0; index < WINDOW; index++) real[REVERSED[index]!] = input[row * HOP + index]! * HANN[index]!;
    imaginary.fill(0);
    fourier(real, imaginary);
    for (let bin = 0; bin < BINS; bin++) result[row * BINS + bin] = Math.hypot(real[bin]!, imaginary[bin]!);
  }
  return result;
}

/** An in-place radix-2 FFT of WINDOW values that are already in bit-reversed order. */
function fourier(real: Float64Array, imaginary: Float64Array): void {
  for (let half = 1; half < WINDOW; half *= 2) {
    const turn = WINDOW / 2 / half;
    for (let start = 0; start < WINDOW; start += 2 * half) {
      for (let index = 0; index < half; index++) {
        const low = start + index;
        const high = low + half;
        const cosine = COSINE[index * turn]!;
        const sine = SINE[index * turn]!;
        const turnedReal = real[high]! * cosine + imaginary[high]! * sine;
        const turnedImaginary = imaginary[high]! * cosine - real[high]! * sine;
        real[high] = real[low]! - turnedReal;
        imaginary[high] = imaginary[low]! - turnedImaginary;
        real[low] = real[low]! + turnedReal;
        imaginary[low] = imaginary[low]! + turnedImaginary;
      }
    }
  }
}
