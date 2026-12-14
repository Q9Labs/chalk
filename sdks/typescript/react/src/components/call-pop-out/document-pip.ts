/** The part of Chrome's Document Picture-in-Picture API the call uses. Safari and Firefox have none of it. */
export interface DocumentPiP extends Pick<EventTarget, "addEventListener" | "removeEventListener"> {
  readonly window: Window | null;
  requestWindow(options: { width: number; height: number; disallowReturnToOpener?: boolean }): Promise<Window>;
}

export function documentPiP(view: Window | undefined = typeof window === "undefined" ? undefined : window): DocumentPiP | undefined {
  if (!view || !("documentPictureInPicture" in view)) return undefined;
  const pip: unknown = view.documentPictureInPicture;
  return typeof pip === "object" && pip !== null && "requestWindow" in pip && typeof pip.requestWindow === "function" && "window" in pip ? (pip as DocumentPiP) : undefined;
}
