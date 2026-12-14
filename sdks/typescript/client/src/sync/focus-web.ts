import { documentPictureInPictureHost, observeDocumentPictureInPicture, type DocumentPictureInPictureHost } from "../media/document-picture-in-picture";
export type FocusAppState = "active" | "inactive" | "background";
export type FocusReport = { readonly state: FocusAppState; readonly windowed: boolean };
export type WebFocusEnvironment = {
  readonly document: Pick<Document, "visibilityState" | "hasFocus" | "addEventListener" | "removeEventListener" | "pictureInPictureElement">;
  readonly window: Pick<Window, "innerWidth" | "innerHeight" | "addEventListener" | "removeEventListener"> & { readonly screen: Pick<Screen, "width" | "height"> };
  readonly setTimeout: typeof globalThis.setTimeout;
  readonly clearTimeout: typeof globalThis.clearTimeout;
  readonly isScreenSharing?: () => boolean;
  readonly isTransientPickerOpen?: () => boolean;
  /** The page's Document Picture-in-Picture host; defaults to the browser's. While its window is open the person is watching the call there. */
  readonly pictureInPicture?: DocumentPictureInPictureHost;
};
const GRACE_MS = 2000;
/** Reports the observable browser window state. A change is held for two seconds so quick switches never flicker. */
export function observeWebFocus(environment: WebFocusEnvironment, report: (report: FocusReport) => void): () => void {
  let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let current = observable(environment);
  const clear = () => {
    if (timer !== null) environment.clearTimeout(timer);
    timer = null;
  };
  const settle = () => {
    timer = null;
    const settled = observable(environment);
    if (same(settled, current)) return;
    current = settled;
    report(current);
  };
  const arm = () => {
    if (timer === null) timer = environment.setTimeout(settle, GRACE_MS);
  };
  const changed = () => {
    if (same(observable(environment), current)) clear();
    else arm();
  };
  report(current);
  environment.document.addEventListener("visibilitychange", changed);
  environment.window.addEventListener("blur", changed);
  environment.window.addEventListener("focus", changed);
  // Closing a floating window while the tab stays hidden fires no page event, so the window's own lifecycle reports it. The
  // browser still answers with the closing window while its pagehide runs, so a floating change always re-reads after the grace.
  const stopFloating = observeDocumentPictureInPicture(arm, environment.pictureInPicture ?? documentPictureInPictureHost());
  return () => {
    clear();
    stopFloating();
    environment.document.removeEventListener("visibilitychange", changed);
    environment.window.removeEventListener("blur", changed);
    environment.window.removeEventListener("focus", changed);
  };
}
function observable(environment: WebFocusEnvironment): FocusReport {
  const windowed = environment.window.innerWidth < environment.window.screen.width || environment.window.innerHeight < environment.window.screen.height;
  if (suppressed(environment)) return { state: "active", windowed };
  if (environment.document.visibilityState === "hidden") return { state: "background", windowed };
  return { state: environment.document.hasFocus() ? "active" : "inactive", windowed };
}
function suppressed(environment: WebFocusEnvironment): boolean {
  return Boolean(environment.isScreenSharing?.() || environment.isTransientPickerOpen?.() || environment.document.pictureInPictureElement || (environment.pictureInPicture ?? documentPictureInPictureHost())?.window);
}
function same(left: FocusReport, right: FocusReport): boolean {
  return left.state === right.state && left.windowed === right.windowed;
}
