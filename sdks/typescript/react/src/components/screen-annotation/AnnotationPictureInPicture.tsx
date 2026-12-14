import PictureInPictureOnIcon from "@hugeicons/core-free-icons/PictureInPictureOnIcon";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChalkTooltip } from "../chalk-ui";
import { useVideoTrack } from "../participant-tile/useVideoTrack";
import { ScreenAnnotationLayer, type ScreenAnnotationLayerProps } from "./ScreenAnnotationLayer";
import { PIP_CSS } from "./AnnotationStyles";

interface DocumentPiP {
  requestWindow(options: { width: number; height: number }): Promise<Window>;
}

function hasDocumentPiP(window: Window): window is Window & { documentPictureInPicture: DocumentPiP } {
  return "documentPictureInPicture" in window && typeof window.documentPictureInPicture === "object" && window.documentPictureInPicture !== null && "requestWindow" in window.documentPictureInPicture && typeof window.documentPictureInPicture.requestWindow === "function";
}

type PictureProps = Pick<ScreenAnnotationLayerProps, "client" | "state" | "presence" | "fontUrl" | "viewerId"> & { readonly track: MediaStreamTrack };

// The window has no app CSS, so it borrows the call's own token values.
const hostTokens = ["--chalk-stage", "--chalk-overlay-strong", "--chalk-overlay-warning", "--chalk-on-overlay", "--chalk-positive", "--chalk-shadow", "--type-caption", "--space-0-5", "--space-1-5", "--space-2-5", "--space-3", "--corner-pill"] as const;

function styleWindow(view: Window): void {
  const host = getComputedStyle(document.querySelector("[data-chalk]") ?? document.documentElement);
  for (const token of hostTokens) view.document.documentElement.style.setProperty(token, host.getPropertyValue(token));
  const sheet = view.document.createElement("style");
  sheet.textContent = PIP_CSS;
  view.document.head.appendChild(sheet);
}

export interface PictureInPicture {
  /** False where the browser has no Document Picture-in-Picture. */
  readonly supported: boolean;
  readonly popup: Window | null;
  readonly opening: boolean;
  readonly denied: boolean;
  /** Opens the marks window, or closes it when it is open. */
  readonly toggle: () => void;
  /** Opens the marks window and leaves an open one as it is. */
  readonly show: () => void;
}

/** The marks window for one live publication. A pending or open window closes when the share ends. */
export function usePictureInPicture(): PictureInPicture {
  const [popup, setPopup] = useState<Window | null>(null);
  const [opening, setOpening] = useState(false);
  const [denied, setDenied] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const current = useRef<Window | null>(null);

  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [dom] A pending or open PiP belongs only to this live publication.
  useEffect(
    () => () => {
      pending.current?.abort();
      const view = current.current;
      current.current = null;
      view?.close();
    },
    [],
  );

  const supported = typeof window !== "undefined" && hasDocumentPiP(window);
  const open = async () => {
    if (pending.current || current.current || typeof window === "undefined" || !hasDocumentPiP(window)) return;
    const attempt = new AbortController();
    pending.current = attempt;
    setOpening(true);
    setDenied(false);
    try {
      const view = await window.documentPictureInPicture.requestWindow({ width: 480, height: 320 });
      if (attempt.signal.aborted) {
        view.close();
        return;
      }
      current.current = view;
      view.addEventListener(
        "pagehide",
        () => {
          if (current.current === view) {
            current.current = null;
            setPopup(null);
          }
        },
        { once: true },
      );
      view.document.title = "Chalk · Shared screen";
      styleWindow(view);
      setPopup(view);
    } catch {
      if (!attempt.signal.aborted) setDenied(true);
    } finally {
      if (!attempt.signal.aborted) setOpening(false);
      pending.current = null;
    }
  };
  return {
    supported,
    popup,
    opening,
    denied,
    toggle: () => (current.current ? current.current.close() : void open()),
    show: () => void open(),
  };
}

/** The marks window's contents, kept apart from its button so the window stays filled while the header shows other controls. */
export function MarksWindow({ pip, ...props }: PictureProps & { readonly pip: PictureInPicture }): React.ReactPortal | null {
  return pip.popup ? createPortal(<Picture {...props} />, pip.popup.document.body) : null;
}

/** The button that opens and closes the marks window. Render MarksWindow beside it. */
export function AnnotationPictureInPicture({ pip, inTab, helperAvailable, hints = false }: { readonly pip: PictureInPicture; readonly inTab: boolean; readonly helperAvailable: boolean; readonly hints?: boolean }): React.JSX.Element | null {
  if (!pip.supported) {
    if (!inTab && helperAvailable) return null;
    return <span className="chalk-ann-status">{inTab ? "Marks are visible in this tab" : "Marks aren’t visible on this device"}</span>;
  }
  return (
    <>
      <ChalkTooltipIf hint={hints ? "Pop out marks" : undefined}>
        <button type="button" className="chalk-ann-pill" disabled={pip.opening} onClick={pip.toggle}>
          <HugeiconsIcon icon={PictureInPictureOnIcon} size={16} aria-hidden="true" />
          <span className="chalk-ann-label">{pip.popup ? "Close marks preview" : "Pop out marks"}</span>
        </button>
      </ChalkTooltipIf>
      {pip.denied ? (
        <span role="status" className="chalk-ann-status">
          {inTab ? "Couldn’t pop out. Marks are visible in this tab." : "Couldn’t pop out. Share a tab to see marks in this call."}
        </span>
      ) : null}
    </>
  );
}

function ChalkTooltipIf({ hint, children }: { readonly hint?: string; readonly children: React.JSX.Element }) {
  return hint ? <ChalkTooltip trigger={children}>{hint}</ChalkTooltip> : children;
}

function Picture({ track, ...props }: PictureProps): React.JSX.Element {
  const video = useRef<HTMLVideoElement>(null);
  useVideoTrack(video, track, true);
  const paused = props.state.paused;
  return (
    <div className="chalk-ann-pip">
      <video ref={video} muted autoPlay playsInline aria-label="Shared screen" />
      <ScreenAnnotationLayer {...props} videoRef={video} track={track} fit="fit" />
      <span className="chalk-ann-pip-status" data-paused={paused ? "" : undefined}>
        <i aria-hidden="true" />
        {paused ? "Marks paused" : "Live marks"}
      </span>
    </div>
  );
}
