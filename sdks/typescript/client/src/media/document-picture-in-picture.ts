/** The part of Chrome's Document Picture-in-Picture API the SDK reads: the open window, and the event fired when one opens. */
export type DocumentPictureInPictureHost = Pick<EventTarget, "addEventListener" | "removeEventListener"> & { readonly window: Window | null };

/** The page's Document Picture-in-Picture host, or undefined where the browser has none (Safari, Firefox, workers, Node). */
export function documentPictureInPictureHost(): DocumentPictureInPictureHost | undefined {
  if (typeof window === "undefined" || !("documentPictureInPicture" in window)) return undefined;
  const host: unknown = window.documentPictureInPicture;
  return typeof host === "object" && host !== null && "window" in host && "addEventListener" in host && "removeEventListener" in host ? (host as DocumentPictureInPictureHost) : undefined;
}

/** The video tracks drawn inside a Document Picture-in-Picture window. The window has its own realm, so this checks shape, not class. */
export function documentPictureInPictureTracks(host: DocumentPictureInPictureHost | undefined = documentPictureInPictureHost()): readonly MediaStreamTrack[] {
  const view = host?.window;
  if (!view) return [];
  return [...view.document.querySelectorAll("video")].flatMap((video) => {
    const stream: unknown = video.srcObject;
    return typeof stream === "object" && stream !== null && "getVideoTracks" in stream && typeof stream.getVideoTracks === "function" ? (stream as MediaStream).getVideoTracks() : [];
  });
}

/**
 * Calls `changed` when a Document Picture-in-Picture window opens, closes, or starts drawing a different video. A window
 * that is already open when this starts is watched too. Returns the cleanup.
 */
export function observeDocumentPictureInPicture(changed: () => void, host: DocumentPictureInPictureHost | undefined = documentPictureInPictureHost()): () => void {
  if (!host) return () => undefined;
  let detach = () => {};
  const watch = (view: Window | null) => {
    detach();
    if (!view) {
      detach = () => {};
      return;
    }
    const closed = () => {
      detach();
      detach = () => {};
      changed();
    };
    // Media events do not bubble; capture sees every video in the window, including ones React mounts later.
    view.document.addEventListener("loadstart", changed, { capture: true });
    view.addEventListener("pagehide", closed);
    detach = () => {
      view.document.removeEventListener("loadstart", changed, { capture: true });
      view.removeEventListener("pagehide", closed);
    };
  };
  const entered = () => {
    watch(host.window);
    changed();
  };
  host.addEventListener("enter", entered);
  watch(host.window);
  return () => {
    host.removeEventListener("enter", entered);
    detach();
  };
}
