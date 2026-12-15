export type VideoRenderSize = { readonly width: number; readonly height: number };
// One track can be drawn in several places at once: a call tile and a floating window. Each place reports its own size.
const sizes = new WeakMap<MediaStreamTrack, Map<object, VideoRenderSize>>();
const SHARED_RENDERER = {};

/**
 * Tells the media client how large the UI draws a remote video, in device pixels. Pass null when the track leaves the screen.
 * A UI that draws the same track in more than one place passes each place (its video element) as `renderer`; the client
 * then sizes the video for the largest visible one, so a small floating copy never lowers the quality of the big one.
 */
export function setVideoRenderSize(track: MediaStreamTrack, size: VideoRenderSize | null, renderer: object = SHARED_RENDERER): void {
  const renderers = sizes.get(track);
  if (size === null) {
    renderers?.delete(renderer);
    if (renderers?.size === 0) sizes.delete(track);
    return;
  }
  if (renderers) renderers.set(renderer, size);
  else sizes.set(track, new Map([[renderer, size]]));
}

/**
 * The largest size `track` is drawn at where people can see it. A renderer in a hidden document (the call's tab behind its
 * floating window) doesn't count while another is visible, so the window's small copy is not pulled at the tab's big layer.
 */
export function videoRenderSize(track: MediaStreamTrack): VideoRenderSize | undefined {
  let largest: VideoRenderSize | undefined;
  let shown: VideoRenderSize | undefined;
  for (const [renderer, size] of sizes.get(track) ?? []) {
    if (!largest || size.height > largest.height) largest = size;
    if ((renderer as { ownerDocument?: Document }).ownerDocument?.visibilityState !== "hidden" && (!shown || size.height > shown.height)) shown = size;
  }
  return shown ?? largest;
}
