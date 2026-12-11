import { deviceCapability } from "../../device-tier/web";
import { bindCameraEffectLifecycle } from "../camera-effect-lifecycle";
import { applyBrowserSuppression, type NoiseSuppressionAssets, type NoiseSuppressionSession, type NoiseSuppressionState } from "./index";
import { NOISE_SUPPRESSOR_PROCESSOR, type WorkletCommand, type WorkletEvent } from "./worklet-protocol";

const CACHE_NAME = "chalk-noise-suppression-v1";
const RESUME_TIMEOUT_MS = 1_500;
const MODEL_TIMEOUT_MS = 8_000;

type Capture = (constraints: MediaStreamConstraints) => Promise<MediaStream>;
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
 * Captures the microphone again with the browser's suppressor set as asked, after stopping `track`. Chromium
 * accepts `applyConstraints({ noiseSuppression })` on a live track but keeps processing as captured, so a
 * capture is the only way to change its suppressor mid-call. The old capture must stop first: while it
 * holds the device, Chromium gives a new capture the device's processing, or with `exact` no echo
 * cancellation at all. So the sent track carries silence while the device reopens. That happens once when
 * the model starts, before the track is sent. Mid-call it happens only once the browser's suppressor has taken
 * over (the tier dropped to `low` or the model failed), and again each time the switch changes after that.
 */
async function recaptureMicrophone(capture: Capture, track: MediaStreamTrack, noiseSuppression: boolean): Promise<MediaStreamTrack> {
  const deviceId = track.getSettings().deviceId;
  const audio = { ...track.getConstraints(), ...(deviceId ? { deviceId: { exact: deviceId } } : {}), noiseSuppression };
  track.stop();
  const stream = await capture({ audio });
  const [next, ...extra] = stream.getTracks();
  for (const other of extra) other.stop();
  if (next?.kind !== "audio") {
    next?.stop();
    throw new Error("Capture returned no microphone");
  }
  return next;
}

/**
 * Returns `null` on a `low` tier device. Otherwise builds mic → AudioWorklet (GTCRN) → MediaStreamDestination, and returns the destination track as the
 * microphone. The browser's suppressor stays on until the model is running, and comes back whenever
 * the tier drops to `low` or the model fails, so suppression never lapses. GTCRN runs on the raw
 * microphone, never on top of the browser's suppressor: where the browser cannot change its suppressor
 * live, the microphone is captured again and swapped in under the worklet, and the sent track stays the
 * same. The returned track owns the source: stopping it stops the microphone and closes the AudioContext.
 */
export async function createSuppressedMicrophone(initial: MediaStreamTrack, assets: NoiseSuppressionAssets, registry: Registry, capture: Capture): Promise<(NoiseSuppressionSession & { readonly track: MediaStreamTrack }) | null> {
  const capability = deviceCapability();
  capability.measure();
  registry.report({ tier: capability.getState().tier });
  // A low tier device keeps the browser's suppressor: no AudioContext, no model download.
  if (capability.getState().tier === "low") return null;
  const context = new AudioContext({ sampleRate: 48_000, latencyHint: "interactive" });
  let source = initial;
  let node: AudioWorkletNode | undefined;
  let input: MediaStreamAudioSourceNode | undefined;
  let unsubscribe = () => {};
  const close = () => {
    unsubscribe();
    node?.port.close();
    node?.disconnect();
    void context.close().catch(() => {});
  };
  // Set once the processed track is handed out.
  let lifecycle: ReturnType<typeof bindCameraEffectLifecycle> | undefined;
  let stopped = false;
  let onEnded = () => {};
  const ended = () => onEnded();
  /**
   * Sets the browser's suppressor on the microphone that feeds the worklet. Where the browser cannot change it
   * live, the microphone is captured again and swapped in under the same sent track. If that capture fails,
   * the microphone is gone: the sent track ends, as it would when the device is unplugged.
   */
  const browserSuppression = async (enabled: boolean) => {
    await applyBrowserSuppression(source, enabled);
    const actual = source.getSettings().noiseSuppression;
    if (actual === undefined || actual === enabled || !node) return;
    const previous = source;
    const previousInput = input;
    previous.removeEventListener("ended", ended);
    const next = await recaptureMicrophone(capture, previous, enabled).catch((cause: unknown) => {
      onEnded();
      throw cause;
    });
    if (stopped) return next.stop();
    source = next;
    input = context.createMediaStreamSource(new MediaStream([next]));
    input.connect(node);
    previousInput?.disconnect();
    next.addEventListener("ended", ended, { once: true });
    lifecycle?.retarget(next);
  };
  try {
    const [wasm] = await Promise.all([cachedAsset(assets.gtcrnWasmUrl), context.audioWorklet.addModule(assets.workletUrl)]);
    node = new AudioWorkletNode(context, NOISE_SUPPRESSOR_PROCESSOR, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: "explicit" });
    const worklet = node;
    input = context.createMediaStreamSource(new MediaStream([source]));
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
      registry.report({ engine: enabled ? "browser_dsp" : "off" });
      // A failed capture has already ended the sent track, which tells the caller the microphone is gone.
      await browserSuppression(enabled).catch(() => {});
    };
    const ready = new Promise<void>((resolve, reject) => {
      worklet.port.onmessage = (event: MessageEvent<WorkletEvent>) => {
        const message = event.data;
        if (message.type === "ready") resolve();
        else if (message.type === "load") capability.reportLoad(message.load);
        else {
          // Before the model runs, the caller falls back to the untouched microphone.
          reject(new Error(message.message));
          if (neural) void useBrowser();
        }
      };
    });
    send({ type: "load", wasm, baseUrl: new URL(assets.workletUrl, globalThis.location?.href).href }, [wasm]);
    await within(ready, MODEL_TIMEOUT_MS, "Noise suppression model");
    // GTCRN must hear the raw microphone. Behind the browser's suppressor it hears a different signal, and the browser's gain control lifts the lowered floor.
    await browserSuppression(false);
    neural = true;
    registry.report({ engine: "gtcrn", tier: capability.getState().tier });
    unsubscribe = capability.subscribe((tier) => {
      registry.report({ tier: tier.tier });
      if (tier.tier === "low" && neural) void useBrowser();
    });

    const output = destination.stream.getAudioTracks()[0];
    if (!output) throw new Error("AudioContext returned no track");
    const session: NoiseSuppressionSession & { readonly track: MediaStreamTrack } = {
      track: output,
      async setEnabled(next) {
        enabled = next;
        if (neural) {
          send({ type: "enabled", enabled: next });
          registry.report({ engine: next ? "gtcrn" : "off" });
        } else await browserSuppression(next);
      },
    };
    const bindings = bindCameraEffectLifecycle(source, output);
    lifecycle = bindings;
    const stopOutput = output.stop.bind(output);
    const stop = () => {
      if (stopped) return;
      stopped = true;
      registry.release(session);
      source.removeEventListener("ended", ended);
      bindings.release();
      close();
      source.stop();
      // The destination track must end too, or a microphone switch would reuse a dead track as live.
      stopOutput();
    };
    onEnded = () => {
      stop();
      output.dispatchEvent(new Event("ended"));
    };
    source.addEventListener("ended", ended, { once: true });
    output.stop = stop;
    output.getSettings = () => source.getSettings();
    output.getConstraints = () => source.getConstraints();
    // While GTCRN owns suppression, the browser's stays off whatever the caller asks.
    output.applyConstraints = (constraints) => source.applyConstraints(neural ? { ...constraints, noiseSuppression: false } : constraints);
    registry.register(session);
    return session;
  } catch (cause) {
    close();
    // A microphone captured here belongs to the pipeline. The caller still owns the one it passed in, unless it was swapped out.
    if (source !== initial) source.stop();
    throw cause;
  }
}
