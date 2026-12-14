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
 * The attribute a floating window puts on each video it draws for a remote publication, set to the publication id. The
 * window's own markup is the record of what it shows, so nothing has to be registered or released beside it.
 */
export const FLOATING_PUBLICATION_ATTRIBUTE = "data-chalk-publication";

const NO_PUBLICATIONS: ReadonlySet<string> = new Set();

/**
 * The remote publications a Document Picture-in-Picture window draws. Their video is pulled even while the tab is hidden,
 * so a person who starts speaking after the tab went to the background still shows video there.
 */
export function documentPictureInPicturePublications(host: DocumentPictureInPictureHost | undefined = documentPictureInPictureHost()): ReadonlySet<string> {
  const view = host?.window;
  return view ? publicationsIn(view.document) : NO_PUBLICATIONS;
}

function publicationsIn(document: Document): ReadonlySet<string> {
  const ids = [...document.querySelectorAll("video")].map((video) => video.getAttribute(FLOATING_PUBLICATION_ATTRIBUTE));
  return new Set(ids.filter((id): id is string => Boolean(id)));
}

/**
 * Calls `changed` when a Document Picture-in-Picture window opens, closes, starts drawing a different video, or names a
 * different publication. A window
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
    const publications = watchPublications(view, changed);
    detach = () => {
      view.document.removeEventListener("loadstart", changed, { capture: true });
      view.removeEventListener("pagehide", closed);
      publications?.disconnect();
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

/** Reports when the set of publications the window names changes; other markup changes in the window stay quiet. */
function watchPublications(view: Window, changed: () => void): MutationObserver | undefined {
  // The window's own realm, since its document belongs to it.
  const Observer: unknown = (view as Window & { MutationObserver?: unknown }).MutationObserver;
  if (typeof Observer !== "function") return undefined;
  const named = () => [...publicationsIn(view.document)].sort().join(" ");
  let last = named();
  const observer = new (Observer as typeof MutationObserver)(() => {
    const next = named();
    if (next === last) return;
    last = next;
    changed();
  });
  observer.observe(view.document, { subtree: true, childList: true, attributeFilter: [FLOATING_PUBLICATION_ATTRIBUTE] });
  return observer;
}
