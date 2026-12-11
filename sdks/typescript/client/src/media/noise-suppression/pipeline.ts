import { deviceCapability } from "../../device-tier/web";
import { bindCameraEffectLifecycle } from "../camera-effect-lifecycle";
import { applyBrowserSuppression, type NoiseSuppressionAssets, type NoiseSuppressionSession, type NoiseSuppressionState } from "./index";
import { NOISE_SUPPRESSOR_PROCESSOR, type WorkletCommand, type WorkletEvent } from "./worklet-protocol";

const CACHE_NAME = "chalk-noise-suppression-v1";
const RESUME_TIMEOUT_MS = 1_500;
const MODEL_TIMEOUT_MS = 8_000;

type Registry = {
  readonly register: (session: NoiseSuppressionSession) => void;
  readonly release: (session: NoiseSuppressionSession) => void;
  readonly report: (next: Partial<NoiseSuppressionState>) => void;
};

/** Reads an immutable asset from the Cache API, so a second call needs no download even when the HTTP cache evicted it. */
export async function cachedAsset(url: string, fetcher: typeof fetch = fetch, storage: CacheStorage | undefined = globalThis.caches): Promise<ArrayBuffer> {
  const cache = await storage?.open(CACHE_NAME).catch(() => undefined);
  const hit = await cache?.match(url).catch(() => undefined);
  if (hit) return hit.arrayBuffer();
  const response = await fetcher(url, { credentials: "same-origin" });
  if (!response.ok) throw new Error(`Noise suppression asset failed: ${response.status}`);
  await cache?.put(url, response.clone()).catch(() => {});
  if (cache) void pruneCache(cache, url);
  return response.arrayBuffer();
}

/** Assets have digest URLs, so any other entry is a previous release. */
async function pruneCache(cache: Cache, keep: string): Promise<void> {
  const keepUrl = new URL(keep, globalThis.location?.href).href;
  for (const request of await cache.keys().catch(() => [] as readonly Request[])) if (request.url !== keepUrl) await cache.delete(request).catch(() => false);
}

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Returns `null` on a `low` tier device. Otherwise builds mic → AudioWorklet (GTCRN) → MediaStreamDestination, and returns the destination track as the
 * microphone. The browser's suppressor stays on until the model is running, and comes back whenever
 * the tier drops to `low` or the model fails, so suppression never lapses. The returned track owns the
 * source: stopping it stops the microphone and closes the AudioContext.
 */
export async function createSuppressedMicrophone(source: MediaStreamTrack, assets: NoiseSuppressionAssets, registry: Registry): Promise<(NoiseSuppressionSession & { readonly track: MediaStreamTrack }) | null> {
  const capability = deviceCapability();
  capability.measure();
  registry.report({ tier: capability.getState().tier });
  // A low tier device keeps the browser's suppressor: no AudioContext, no model download.
  if (capability.getState().tier === "low") return null;
  const context = new AudioContext({ sampleRate: 48_000, latencyHint: "interactive" });
  let node: AudioWorkletNode | undefined;
  let unsubscribe = () => {};
  const close = () => {
    unsubscribe();
    node?.port.close();
    node?.disconnect();
    void context.close().catch(() => {});
  };
  try {
    const [wasm] = await Promise.all([cachedAsset(assets.gtcrnWasmUrl), context.audioWorklet.addModule(assets.workletUrl)]);
    node = new AudioWorkletNode(context, NOISE_SUPPRESSOR_PROCESSOR, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: "explicit" });
    const worklet = node;
    const input = context.createMediaStreamSource(new MediaStream([source]));
    const destination = context.createMediaStreamDestination();
    input.connect(worklet).connect(destination);
    if (context.state !== "running") await within(context.resume(), RESUME_TIMEOUT_MS, "AudioContext resume");
    if (context.state !== "running") throw new Error("AudioContext is not running");

    let enabled = true;
    let neural = false;
    const send = (command: WorkletCommand, transfer: Transferable[] = []) => worklet.port.postMessage(command, transfer);
    const useBrowser = async () => {
      neural = false;
      send({ type: "enabled", enabled: false });
      await applyBrowserSuppression(source, enabled);
      registry.report({ engine: enabled ? "browser_dsp" : "off" });
    };
    const ready = new Promise<void>((resolve, reject) => {
      worklet.port.onmessage = (event: MessageEvent<WorkletEvent>) => {
        const message = event.data;
        if (message.type === "ready") resolve();
        else if (message.type === "load") capability.reportLoad(message.load);
        else {
          reject(new Error(message.message));
          void useBrowser();
        }
      };
    });
    send({ type: "load", wasm, baseUrl: new URL(assets.workletUrl, globalThis.location?.href).href }, [wasm]);
    await within(ready, MODEL_TIMEOUT_MS, "Noise suppression model");
    neural = true;
    await applyBrowserSuppression(source, false);
    registry.report({ engine: "gtcrn", tier: capability.getState().tier });
    unsubscribe = capability.subscribe((tier) => {
      registry.report({ tier: tier.tier });
      if (tier.tier === "low" && neural) void useBrowser();
    });

    const output = destination.stream.getAudioTracks()[0];
    if (!output) throw new Error("AudioContext returned no track");
    let stopped = false;
    const session: NoiseSuppressionSession & { readonly track: MediaStreamTrack } = {
      track: output,
      async setEnabled(next) {
        enabled = next;
        if (neural) {
          send({ type: "enabled", enabled: next });
          registry.report({ engine: next ? "gtcrn" : "off" });
        } else await applyBrowserSuppression(source, next);
      },
    };
    const releaseBindings = bindCameraEffectLifecycle(source, output);
    const stopOutput = output.stop.bind(output);
    const stop = () => {
      if (stopped) return;
      stopped = true;
      registry.release(session);
      source.removeEventListener("ended", ended);
      releaseBindings();
      close();
      source.stop();
      // The destination track must end too, or a microphone switch would reuse a dead track as live.
      stopOutput();
    };
    const ended = () => {
      stop();
      output.dispatchEvent(new Event("ended"));
    };
    source.addEventListener("ended", ended, { once: true });
    output.stop = stop;
    output.getSettings = () => source.getSettings();
    output.getConstraints = () => source.getConstraints();
    output.applyConstraints = (constraints) => source.applyConstraints(neural && enabled ? { ...constraints, noiseSuppression: false } : constraints);
    registry.register(session);
    return session;
  } catch (cause) {
    close();
    throw cause;
  }
}
