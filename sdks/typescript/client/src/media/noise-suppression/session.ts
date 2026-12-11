/** What the page-load module and the lazily loaded microphone and pipeline chunks share, kept apart so none of them imports another. */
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
export type MicrophoneProcessing = {
  readonly signal?: AbortSignal;
  /** Captures the microphone again, for a browser that cannot change its own suppressor on a live track. */
  readonly capture: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  readonly load?: () => Promise<typeof import("./pipeline")>;
};

/** Asks the browser's own suppressor for `enabled`. Some browsers resolve this without changing the live track, so callers read `getSettings()` back. */
export function applyBrowserSuppression(track: MediaStreamTrack, enabled: boolean): Promise<void> {
  if (track.readyState === "ended" || !track.applyConstraints) return Promise.resolve();
  return track.applyConstraints({ ...track.getConstraints?.(), noiseSuppression: enabled }).catch(() => {});
}
