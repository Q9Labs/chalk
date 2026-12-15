/**
 * The microphone capture boundary. It loads with the first microphone, beside the capture, in the capture operations chunk,
 * so the page-load module keeps only the switch's state: every live microphone it knows of was captured through here.
 */
import { createSuppressedMicrophone, recaptureMicrophone } from "./pipeline";
import type { MicrophoneProcessing, NoiseSuppressionAssets, NoiseSuppressionSession, NoiseSuppressionState } from "./session";

type Report = (next: Partial<NoiseSuppressionState>) => void;

/** Asks the browser's own suppressor on a plain microphone for `enabled`. A track that is gone, or a fake without constraints, is left alone. */
function applyBrowserSuppression(track: MediaStreamTrack, enabled: boolean): Promise<void> {
  if (track.readyState === "ended" || !track.applyConstraints) return Promise.resolve();
  return track.applyConstraints({ ...track.getConstraints?.(), noiseSuppression: enabled }).catch(() => {});
}

const sessions = new Set<NoiseSuppressionSession>();
const plainTracks = new Set<MediaStreamTrack>();

/** Moves every live microphone to the switch's new position. */
export async function switchLive(enabled: boolean): Promise<void> {
  await Promise.all([...[...sessions].map((session) => session.setEnabled(enabled)), ...[...plainTracks].map((track) => applyBrowserSuppression(track, enabled))]);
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

/**
 * Gives a plain microphone the browser's suppressor. One captured raw for GTCRN that did not run cannot get it on a
 * live track in Chromium, so it is captured again; if that fails, the microphone is gone.
 */
async function browserSuppressed(stream: MediaStream, source: MediaStreamTrack, capture: MicrophoneProcessing["capture"]): Promise<MediaStream> {
  await applyBrowserSuppression(source, true);
  const track = source.getSettings?.().noiseSuppression === false ? await recaptureMicrophone(capture, source, true) : source;
  trackPlain(track);
  return track === source ? stream : new MediaStream([...stream.getTracks().filter((other) => other !== source), track]);
}

/** The processed microphone replaces the raw one before preview or the SFU sees it. */
export async function processMicrophone(stream: MediaStream, { signal, capture, load = async () => ({ createSuppressedMicrophone }) }: MicrophoneProcessing, assets: NoiseSuppressionAssets | undefined, enabled: boolean, report: Report): Promise<MediaStream> {
  const source = stream.getAudioTracks?.()[0];
  if (!source) return stream;
  report({ engine: enabled ? "browser_dsp" : "off" });
  if (!assets || !enabled) {
    trackPlain(source);
    return stream;
  }
  try {
    if (typeof globalThis.AudioWorkletNode !== "function") throw new Error("AudioWorklet is unavailable");
    const pipeline = await load();
    signal?.throwIfAborted();
    const session = await pipeline.createSuppressedMicrophone(source, assets, { register: (live) => sessions.add(live), release: (live) => sessions.delete(live), report }, capture);
    if (session && signal?.aborted) {
      session.track.stop();
      stopAll(stream);
      signal.throwIfAborted();
    }
    if (session) return new MediaStream([...stream.getTracks().filter((track) => track !== source), session.track]);
  } catch (cause) {
    // A caller who left during setup must not keep a live microphone or camera. Nor may anything captured with a microphone the
    // pipeline already swapped out: that one is gone, so this is a failed capture.
    if (signal?.aborted || source.readyState === "ended") {
      stopAll(stream);
      throw cause;
    }
    report({ engine: "browser_dsp" });
  }
  // A low tier device, or a model that did not start: the browser's suppressor takes over.
  return browserSuppressed(stream, source, capture).catch((cause: unknown) => {
    stopAll(stream);
    throw cause;
  });
}
