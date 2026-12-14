/** Fills the screen with the call frame, or leaves full screen. */
export function toggleCallFullscreen() {
  const frame = document.activeElement?.closest<HTMLElement>("[data-part=call-frame]") ?? document.querySelector<HTMLElement>("[data-part=call-frame]");
  const request = document.fullscreenElement ? document.exitFullscreen() : frame?.requestFullscreen();
  // The browser can refuse (an embedding frame without the fullscreen permission); the call stays as it is.
  request?.catch(() => undefined);
}
