import { setVideoRenderSize } from "@q9labsai/chalk-client";
import { useEffect, useRef, useState, type RefObject } from "react";
/**
 * - `idle`: nothing attached (no track, disabled, or track not live)
 * - `loading`: attached, waiting for the first decoded frame
 * - `playing`: frames are rendering
 * - `muted`: track attached but the source is not producing frames (remote paused / network)
 * - `ended`: the track ended while attached
 * - `error`: playback was refused by the browser
 */
export type VideoTrackStatus = "idle" | "loading" | "playing" | "muted" | "ended" | "error";
/**
 * Attaches a MediaStreamTrack to a video element and reports whether frames are actually rendering.
 * Detaches (clears srcObject) on change or unmount so tiles never show a frozen last frame.
 */
export function useVideoTrack(videoRef: RefObject<HTMLVideoElement | null>, track: MediaStreamTrack | null | undefined, enabled: boolean): VideoTrackStatus {
  const [status, setStatus] = useState<VideoTrackStatus>("idle");
  const loadedRef = useRef(false);
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-ts -- [resource] Attach the call-owned video track and observe playback; detach the wrapper and listeners without stopping the shared track.
  useEffect(() => {
    const video = videoRef.current;
    loadedRef.current = false;
    if (!video || !track || !enabled || track.readyState !== "live") {
      if (video) video.srcObject = null;
      setStatus("idle");
      return;
    }
    const stream = new MediaStream([track]);
    video.srcObject = stream;
    setStatus(track.muted ? "muted" : "loading");
    const onLoaded = () => {
      loadedRef.current = true;
      setStatus(track.readyState !== "live" ? "ended" : track.muted ? "muted" : "playing");
    };
    const onMute = () => setStatus("muted");
    const onUnmute = () => setStatus(loadedRef.current ? "playing" : "loading");
    const onEnded = () => setStatus("ended");
    video.addEventListener("loadeddata", onLoaded);
    track.addEventListener("mute", onMute);
    track.addEventListener("unmute", onUnmute);
    track.addEventListener("ended", onEnded);
    // The media client picks a lower simulcast layer for a small tile. A video in a floating window is measured by that
    // window, which keeps rendering while this tab is hidden.
    const view: (Window & typeof globalThis) | null = video.ownerDocument.defaultView;
    const Observer = view?.ResizeObserver ?? (typeof ResizeObserver === "undefined" ? undefined : ResizeObserver);
    const sizeObserver = Observer
      ? new Observer(([entry]) => {
          const scale = (view ?? window).devicePixelRatio || 1;
          if (entry) setVideoRenderSize(track, { width: entry.contentRect.width * scale, height: entry.contentRect.height * scale }, video);
        })
      : undefined;
    sizeObserver?.observe(video);
    video.play().catch((cause: unknown) => {
      // AbortError: attach superseded by a newer track before playback began — the newer effect owns the element.
      if (cause instanceof DOMException && cause.name === "AbortError") return;
      setStatus("error");
    });
    return () => {
      sizeObserver?.disconnect();
      setVideoRenderSize(track, null, video);
      video.removeEventListener("loadeddata", onLoaded);
      track.removeEventListener("mute", onMute);
      track.removeEventListener("unmute", onUnmute);
      track.removeEventListener("ended", onEnded);
      video.srcObject = null;
      // Release this playback wrapper without stopping the track owned by the call.
      stream.removeTrack(track);
    };
  }, [enabled, track, videoRef]);
  return status;
}
