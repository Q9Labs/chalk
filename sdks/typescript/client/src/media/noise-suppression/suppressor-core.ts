/** A neural denoiser that takes and returns fixed-size frames (GTCRN: 768 samples at 48 kHz). */
export type FrameEngine = { readonly frameSize: number; readonly process: (frame: Float32Array) => Float32Array; readonly destroy: () => void };

/** One path from input to output: a denoiser, or `null` for the untouched signal. */
class Lane {
  readonly #engine: FrameEngine | null;
  readonly #input: Float32Array;
  #filled = 0;
  #output: Float32Array;
  #read = 0;
  #write = 0;
  constructor(engine: FrameEngine | null) {
    this.#engine = engine;
    this.#input = new Float32Array(engine?.frameSize ?? 0);
    this.#output = new Float32Array((engine?.frameSize ?? 0) * 2 + 256);
  }
  get engine() {
    return this.#engine;
  }
  /** Feeds one render quantum and returns the milliseconds the engine spent, measured with `clock`. */
  push(quantum: Float32Array, clock: () => number): number {
    if (!this.#engine) {
      this.#append(quantum);
      return 0;
    }
    let busy = 0;
    let offset = 0;
    while (offset < quantum.length) {
      const take = Math.min(quantum.length - offset, this.#input.length - this.#filled);
      this.#input.set(quantum.subarray(offset, offset + take), this.#filled);
      this.#filled += take;
      offset += take;
      if (this.#filled === this.#input.length) {
        const started = clock();
        const frame = this.#engine.process(this.#input);
        busy += clock() - started;
        this.#append(frame);
        this.#filled = 0;
      }
    }
    return busy;
  }
  available(): number {
    return this.#write - this.#read;
  }
  pull(target: Float32Array): void {
    target.set(this.#output.subarray(this.#read, this.#read + target.length));
    this.#read += target.length;
  }
  destroy(): void {
    this.#engine?.destroy();
  }
  #append(samples: Float32Array): void {
    if (this.#write + samples.length > this.#output.length) {
      this.#output.copyWithin(0, this.#read, this.#write);
      this.#write -= this.#read;
      this.#read = 0;
    }
    if (this.#write + samples.length > this.#output.length) {
      const grown = new Float32Array((this.#write + samples.length) * 2);
      grown.set(this.#output.subarray(0, this.#write));
      this.#output = grown;
    }
    this.#output.set(samples, this.#write);
    this.#write += samples.length;
  }
}

/**
 * The render-thread half of noise suppression, kept free of AudioWorklet globals so tests run it with the
 * real model. A swap runs the incoming path beside the current one until it has output, then crossfades
 * over one quantum: switching engine or bypass never clicks and never drops a quantum.
 */
export class SuppressorCore {
  readonly #clock: () => number;
  readonly #sampleRate: number;
  readonly #reportEvery: number;
  #current = new Lane(null);
  #incoming: Lane | null = null;
  #scratch = new Float32Array(0);
  #busyMs = 0;
  #quanta = 0;
  constructor(options: { readonly clock: () => number; readonly sampleRate: number; readonly reportEveryQuanta?: number }) {
    this.#clock = options.clock;
    this.#sampleRate = options.sampleRate;
    this.#reportEvery = options.reportEveryQuanta ?? 188;
  }
  /** `null` passes the signal through untouched. The previous engine is destroyed once the swap completes. */
  use(engine: FrameEngine | null): void {
    this.#incoming?.destroy();
    this.#incoming = new Lane(engine);
  }
  get engine(): FrameEngine | null {
    return (this.#incoming ?? this.#current).engine;
  }
  /** Processes one quantum. Returns the load (engine time over real time) when a report window closes. */
  process(input: Float32Array, output: Float32Array): number | undefined {
    if (this.#scratch.length !== output.length) this.#scratch = new Float32Array(output.length);
    this.#busyMs += this.#current.push(input, this.#clock);
    if (this.#incoming) this.#busyMs += this.#incoming.push(input, this.#clock);
    this.#emit(output);
    return this.#account(output.length);
  }
  destroy(): void {
    this.#current.destroy();
    this.#incoming?.destroy();
    this.#incoming = null;
  }
  #emit(output: Float32Array): void {
    const current = this.#current;
    if (current.available() >= output.length) current.pull(output);
    else output.fill(0);
    const incoming = this.#incoming;
    if (!incoming || incoming.available() < output.length) return;
    incoming.pull(this.#scratch);
    const last = output.length - 1 || 1;
    for (let i = 0; i < output.length; i++) {
      const fade = i / last;
      output[i] = output[i]! * (1 - fade) + this.#scratch[i]! * fade;
    }
    current.destroy();
    this.#current = incoming;
    this.#incoming = null;
  }
  #account(samples: number): number | undefined {
    this.#quanta++;
    if (this.#quanta < this.#reportEvery) return undefined;
    const audioMs = (this.#quanta * samples * 1000) / this.#sampleRate;
    const load = this.#busyMs / audioMs;
    this.#busyMs = 0;
    this.#quanta = 0;
    return load;
  }
}
