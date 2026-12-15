/**
 * Microphone noise suppression, on by default behind the one Noise suppression switch.
 *
 * The engine follows the device tier, which the pipeline chunk measures: `medium` and `high` run GTCRN in an AudioWorklet between the
 * microphone and the sender, and `low` keeps the browser's own suppressor. Nothing heavy loads with the
 * page: the pipeline chunk and the model load only when a microphone starts with suppression on. Any
 * failure (no AudioWorklet, no WebAssembly SIMD, a blocked download, a suspended AudioContext) leaves the
 * browser's suppressor on instead, so the microphone is never worse than before.
 */
import { loadCaptureOperations } from "../camera-effects";
import type { MicrophoneProcessing, NoiseSuppressionAssets, NoiseSuppressionState } from "./session";

export type { NoiseSuppressionAssets, NoiseSuppressionEngine, NoiseSuppressionState } from "./session";

let assets: NoiseSuppressionAssets | undefined;
let state: NoiseSuppressionState = { enabled: true, engine: "browser_dsp" };
const listeners = new Set<() => void>();
/** The capture boundary, loaded with the first microphone. Until then no microphone is live. */
let boundary: Promise<typeof import("../capture-operations") | undefined> | undefined;
const loadBoundary = () => (boundary ??= loadCaptureOperations().catch(() => undefined));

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
function report(next: Partial<NoiseSuppressionState>): void {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

/** Turns suppression on or off for every live microphone and for the next capture. A microphone running GTCRN reports it back. */
export async function setNoiseSuppression(enabled: boolean): Promise<void> {
  report({ enabled, engine: enabled ? "browser_dsp" : "off" });
  await (await boundary)?.switchLive(enabled);
}

/**
 * Keeps echo cancellation and gain control on, and the caller's device choice, whatever suppression does. Asking for a
 * microphone also starts loading the capture boundary, so it downloads while the browser opens the device.
 * GTCRN must hear the raw microphone, so where it is expected to run the browser's suppressor is off from the start:
 * Chromium cannot turn it off on a live track, and turning it off later would open the device a second time. The raw
 * microphone is not sent before the model runs, and it gets the browser's suppressor back if the model does not run.
 */
export function microphoneConstraints(audio: MediaStreamConstraints["audio"]): MediaStreamConstraints["audio"] {
  if (!audio) return audio;
  void loadBoundary();
  return { echoCancellation: true, autoGainControl: true, ...(audio === true ? {} : audio), noiseSuppression: state.enabled && !(assets && state.tier !== "low") };
}

/** Capture boundary: the processed microphone replaces the raw one before preview or the SFU sees it. Without the boundary chunk the microphone keeps the suppressor it was captured with. */
export async function processMicrophoneStream(stream: MediaStream, processing: MicrophoneProcessing): Promise<MediaStream> {
  const microphones = await loadBoundary();
  return microphones ? microphones.processMicrophone(stream, processing, assets, state.enabled, report) : stream;
}
