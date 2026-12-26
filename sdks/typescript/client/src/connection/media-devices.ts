import type { ScreenShareOptions, ScreenShareCapture } from "../media/plane";
import type { ConnectionMediaDevices } from "./dependencies";
import { ConnectionError } from "./types";
import { markMediaFailure } from "../media/failure-diagnostics";
import { processCameraStream } from "../media/camera-effects";
import { microphoneConstraints, processMicrophoneStream } from "../media/noise-suppression";
import { createRefusalLatch, type PermissionQuery } from "./refusal-latch";

export function createBrowserMediaDevices(mediaDevices: MediaDevices | undefined = globalThis.navigator?.mediaDevices, permissions: PermissionQuery | undefined = globalThis.navigator?.permissions as PermissionQuery | undefined): ConnectionMediaDevices {
  const latch = createRefusalLatch(permissions);
  return {
    allowRetry: latch.allowAll,
    async getUserMedia(constraints, signal) {
      const wanted = latch.wantedBy(constraints);
      latch.rejectIfRefused(wanted);
      if (!mediaDevices?.getUserMedia || globalThis.isSecureContext === false) throw new ConnectionError({ code: "unsupported_environment", action: null, recoverable: false, message: "Browser media capture is unavailable. Use a supported browser over HTTPS." });
      try {
        const stream = await processCameraStream(await mediaDevices.getUserMedia({ ...constraints, audio: microphoneConstraints(constraints.audio) }), signal);
        return await processMicrophoneStream(stream, { signal, capture: (again) => mediaDevices.getUserMedia(again) });
      } catch (error) {
        markMediaFailure(error, "local_capture");
        latch.noteFailure(wanted, error);
        throw error;
      }
    },
    async getDisplayMedia(constraints) {
      if (!mediaDevices?.getDisplayMedia) throw new DOMException("Browser display capture is unavailable", "NotSupportedError");
      return mediaDevices.getDisplayMedia(constraints);
    },
    async enumerateDevices() {
      if (!mediaDevices?.enumerateDevices) return [];
      return mediaDevices.enumerateDevices();
    },
    releaseTrack: (track) => track.stop(),
  };
}

/** Releases every track through the adapter object, so an adapter that keeps state in `this` works. One failing release cannot keep the others open; the first error is thrown after all were tried. */
export function releaseTracks(devices: Pick<ConnectionMediaDevices, "releaseTrack">, tracks: Iterable<MediaStreamTrack>): void {
  const failures: unknown[] = [];
  for (const track of tracks) {
    try {
      devices.releaseTrack(track);
    } catch (cause) {
      failures.push(cause);
    }
  }
  if (failures.length > 0) throw failures[0];
}

export function stopStream(stream: MediaStream | null | undefined): void {
  for (const track of stream?.getTracks() ?? []) {
    if (track.readyState !== "ended") track.stop();
  }
}

export function streamFromTracks(tracks: readonly MediaStreamTrack[]): MediaStream {
  return { getTracks: () => [...tracks] } as MediaStream;
}

export function requireDisplayVideoTrack(stream: MediaStream): MediaStreamTrack {
  const video = stream.getVideoTracks()[0];
  if (!video) {
    stopStream(stream);
    throw new TypeError("Display capture did not return a video track");
  }
  for (const track of stream.getTracks()) {
    if (track !== video && track.kind !== "audio") track.stop();
  }
  // Shared screens are mostly slides, documents and code. "detail" tells the
  // encoder to drop frame rate before resolution on a thin link, so text stays
  // readable instead of blurring to keep motion smooth.
  if (!video.contentHint) video.contentHint = "detail";
  return video;
}

// A 4K or Retina screen is captured at 1440p at most. A share is held to 1.2 Mbps, so more
// pixels would make each slide change take longer to sharpen and cost the sharer's and every
// viewer's computer more. The browser scales the capture down in shape and never up.
const SCREEN_CAPTURE_MAX = { width: { max: 2560 }, height: { max: 1440 } };

/**
 * Browser picker hints, not guarantees about the selected source.
 *
 * `surfaceSwitching: "include"` lets Chrome offer "Share this tab instead" while a tab is shared, so the
 * presenter moves the share to another tab without stopping it. Chrome offers it only for a tab share, not
 * a window or screen (the only captures Chalk Helper binds), and never on the call's own tab. The same track
 * carries on, so the publication, viewers and recording continue. Chrome does not tell the page that the tab
 * changed, so marks on the share stay where they are, as they do when the shared tab scrolls or navigates.
 *
 * With no preferred surface the picker opens on tabs: only a tab share shows the marks in the sharer's own
 * call, so it is the share that teaching starts from. The person can still pick a window or the whole screen.
 */
export function displayMediaConstraints(options: ScreenShareOptions = {}): DisplayMediaStreamOptions & { selfBrowserSurface: "exclude"; surfaceSwitching: "include"; systemAudio: "exclude"; audio: boolean | (MediaTrackConstraints & { suppressLocalAudioPlayback: boolean }) } {
  return {
    video: { displaySurface: options.surface ?? "browser", ...SCREEN_CAPTURE_MAX },
    audio: options.audio ? { suppressLocalAudioPlayback: false, echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false,
    systemAudio: "exclude",
    selfBrowserSurface: "exclude",
    surfaceSwitching: "include",
  };
}

export function screenShareCapture(track: MediaStreamTrack): ScreenShareCapture {
  const surface = track.getSettings().displaySurface;
  return { surface: surface === "monitor" || surface === "window" || surface === "browser" ? surface : null, label: track.label || null };
}
