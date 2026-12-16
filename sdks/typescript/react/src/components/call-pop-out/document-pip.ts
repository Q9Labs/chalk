/** The part of Chrome's Document Picture-in-Picture API the call uses. Safari and Firefox have none of it. */
export interface DocumentPiP extends Pick<EventTarget, "addEventListener" | "removeEventListener"> {
  readonly window: Window | null;
  requestWindow(options: { width: number; height: number; disallowReturnToOpener?: boolean }): Promise<Window>;
}

/** The browser's Document Picture-in-Picture, or undefined where it has none (Safari, Firefox, phones, the server). */
export function documentPiP(): DocumentPiP | undefined {
  return typeof window === "undefined" ? undefined : (window as { documentPictureInPicture?: DocumentPiP }).documentPictureInPicture;
}
