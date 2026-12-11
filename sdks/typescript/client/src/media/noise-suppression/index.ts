/**
 * Microphone noise suppression, on by default behind the one Noise suppression switch.
 *
 * The engine follows the device tier, which the pipeline chunk measures: `medium` and `high` run GTCRN in an AudioWorklet between the
 * microphone and the sender, and `low` keeps the browser's own suppressor. Nothing heavy loads with the
 * page: the pipeline chunk and the model load only when a microphone starts with suppression on. Any
 * failure (no AudioWorklet, no WebAssembly SIMD, a blocked download, a suspended AudioContext) leaves the
 * browser's suppressor on instead, so the microphone is never worse than before.
 */
import type { DeviceTier } from "../../device-tier/device-tier";

export type NoiseSuppressionEngine = "gtcrn" | "browser_dsp" | "off";
/** `tier` is absent until a microphone has started with suppression on, because only then is the device measured. */
export type NoiseSuppressionState = { readonly enabled: boolean; readonly engine: NoiseSuppressionEngine; readonly tier?: DeviceTier };
export type NoiseSuppressionAssets = {
  /** The bundled `noise-suppression/worklet` entry. */
  readonly workletUrl: string;
  /** The pinned `@sapphi-red/gtcrn-wasm` model binary. */
  readonly gtcrnWasmUrl: string;
};
/** A live processed microphone: the pipeline chunk implements it. */
export type NoiseSuppressionSession = { readonly setEnabled: (enabled: boolean) => Promise<void> };

let assets: NoiseSuppressionAssets | undefined;
let state: NoiseSuppressionState = { enabled: true, engine: "browser_dsp" };
const listeners = new Set<() => void>();
const sessions = new Set<NoiseSuppressionSession>();
const plainTracks = new Set<MediaStreamTrack>();

/** Call before creating a browser Space client. Without assets the browser's suppressor is used. */
export function configureNoiseSuppression(next: NoiseSuppressionAssets): void {
  assets = next;
}
export function getNoiseSuppression(): NoiseSuppressionState {
  return state;
}
export function subscribeNoiseSuppression(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function reportNoiseSuppression(next: Partial<NoiseSuppressionState>): void {
  const merged = { ...state, ...next };
  if (merged.enabled === state.enabled && merged.engine === state.engine && merged.tier === state.tier) return;
  state = merged;
  for (const listener of listeners) listener();
}

/** Turns suppression on or off for every live microphone and for the next capture. */
export async function setNoiseSuppression(enabled: boolean): Promise<void> {
  reportNoiseSuppression({ enabled, ...(enabled ? {} : { engine: "off" as const }) });
  await Promise.all([...[...sessions].map((session) => session.setEnabled(enabled)), ...[...plainTracks].map((track) => applyBrowserSuppression(track, enabled))]);
  if (enabled && sessions.size === 0) reportNoiseSuppression({ engine: "browser_dsp" });
}

/** Keeps echo cancellation and gain control on, and the caller's device choice, whatever suppression does. */
export function microphoneConstraints(audio: MediaStreamConstraints["audio"]): MediaStreamConstraints["audio"] {
  if (!audio) return audio;
  return { echoCancellation: true, autoGainControl: true, ...(audio === true ? {} : audio), noiseSuppression: state.enabled };
}

export function applyBrowserSuppression(track: MediaStreamTrack, enabled: boolean): Promise<void> {
  if (track.readyState === "ended" || !track.applyConstraints) return Promise.resolve();
  return track.applyConstraints({ ...track.getConstraints?.(), noiseSuppression: enabled }).catch(() => {});
}

function stopAll(stream: MediaStream): void {
  for (const track of stream.getTracks()) if (track.readyState !== "ended") track.stop();
}

function trackPlain(track: MediaStreamTrack): void {
  plainTracks.add(track);
  track.addEventListener?.("ended", () => plainTracks.delete(track), { once: true });
  const stop = track.stop.bind(track);
  track.stop = () => {
    plainTracks.delete(track);
    stop();
  };
}

export type MicrophoneProcessing = {
  readonly signal?: AbortSignal;
  /** Captures the microphone again, for a browser that cannot change its own suppressor on a live track. */
  readonly capture: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  readonly load?: () => Promise<typeof import("./pipeline")>;
};

/** Capture boundary: the processed microphone replaces the raw one before preview or the SFU sees it. */
export async function processMicrophoneStream(stream: MediaStream, { signal, capture, load = () => import("./pipeline") }: MicrophoneProcessing): Promise<MediaStream> {
  const source = stream.getAudioTracks?.()[0];
  if (!source) return stream;
  reportNoiseSuppression({ engine: state.enabled ? "browser_dsp" : "off" });
  if (!assets || !state.enabled || typeof globalThis.AudioWorkletNode !== "function") {
    trackPlain(source);
    return stream;
  }
  try {
    const pipeline = await load();
    signal?.throwIfAborted();
    const session = await pipeline.createSuppressedMicrophone(source, assets, { register: (live) => sessions.add(live), release: (live) => sessions.delete(live), report: reportNoiseSuppression }, capture);
    if (!session) {
      trackPlain(source);
      return stream;
    }
    if (signal?.aborted) {
      session.track.stop();
      stopAll(stream);
      signal.throwIfAborted();
    }
    return new MediaStream([...stream.getTracks().filter((track) => track !== source), session.track]);
  } catch (cause) {
    if (signal?.aborted) {
      // A caller who left during setup must not keep a live microphone or camera.
      stopAll(stream);
      throw cause;
    }
    // A microphone the pipeline already swapped out is gone, so this is a failed capture, and nothing captured with it may stay on.
    if (source.readyState === "ended") {
      stopAll(stream);
      throw cause;
    }
    // The browser's suppressor is still on, because the pipeline turns it off only once the model runs.
    trackPlain(source);
    reportNoiseSuppression({ engine: "browser_dsp" });
    return stream;
  }
}
