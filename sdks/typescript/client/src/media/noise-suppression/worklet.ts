/**
 * AudioWorklet entry: bundle this file on its own (Vite: `?worker&url`) and pass its URL as
 * `NoiseSuppressionAssets.workletUrl`. The main thread sends the model bytes, because worklets
 * cannot fetch.
 */
import { GtcrnProcessor, loadGtcrnModule, type GtcrnModule } from "@sapphi-red/gtcrn-wasm";
import { SuppressorCore, type FrameEngine } from "./suppressor-core";
import { NOISE_SUPPRESSOR_PROCESSOR, type WorkletCommand, type WorkletEvent } from "./worklet-protocol";

declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void;

/**
 * A classic-script worker build (Vite's `?worker&url`) rewrites the glue's `import.meta.url` to
 * `self.location.href`, and AudioWorkletGlobalScope has neither. The main thread sends the worklet URL.
 */
function provideLocation(baseUrl: string): void {
  const scope = globalThis as { self?: unknown; location?: unknown };
  scope.self ??= globalThis;
  scope.location ??= { href: baseUrl };
}

function gtcrnEngine(module: GtcrnModule): FrameEngine {
  const processor = new GtcrnProcessor(module, { sampleRate: 48_000 });
  return { frameSize: processor.frameSize, process: (frame) => processor.process(frame), destroy: () => processor.destroy() };
}

class ChalkNoiseSuppressor extends AudioWorkletProcessor {
  readonly #core = new SuppressorCore({ clock: () => Date.now(), sampleRate });
  #module: GtcrnModule | undefined;
  #enabled = true;
  #failed = false;
  constructor() {
    super();
    this.port.onmessage = (event: MessageEvent<WorkletCommand>) => void this.#command(event.data);
  }
  async #command(command: WorkletCommand): Promise<void> {
    try {
      if (command.type === "load") {
        provideLocation(command.baseUrl);
        // `locateFile` keeps the glue from building a URL: AudioWorkletGlobalScope has no `URL` either.
        this.#module = await loadGtcrnModule({ wasmBinary: command.wasm, locateFile: (path) => path });
        this.#apply();
        this.#send({ type: "ready" });
      } else {
        this.#enabled = command.enabled;
        this.#apply();
      }
    } catch (cause) {
      this.#failed = true;
      this.#core.use(null);
      this.#send({ type: "failed", message: cause instanceof Error ? cause.message : String(cause) });
    }
  }
  #apply(): void {
    const wanted = this.#enabled && this.#module !== undefined;
    if (wanted === (this.#core.engine !== null)) return;
    this.#core.use(wanted && this.#module ? gtcrnEngine(this.#module) : null);
  }
  #send(event: WorkletEvent): void {
    this.port.postMessage(event);
  }
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const input = inputs[0]?.[0];
    const output = outputs[0]?.[0];
    if (!output) return true;
    if (!input || this.#failed) {
      if (input) output.set(input);
      return true;
    }
    try {
      const load = this.#core.process(input, output);
      if (load !== undefined) this.#send({ type: "load", load });
    } catch (cause) {
      // A model that throws mid-call must not silence the microphone: pass the signal through from now on.
      this.#failed = true;
      output.set(input);
      this.#send({ type: "failed", message: cause instanceof Error ? cause.message : String(cause) });
    }
    return true;
  }
}

registerProcessor(NOISE_SUPPRESSOR_PROCESSOR, ChalkNoiseSuppressor);
