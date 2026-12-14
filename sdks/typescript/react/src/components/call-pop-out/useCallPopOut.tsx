import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { preloadable } from "../../internal/preloadable";
import { storedSetting } from "../../internal/stored-setting";
import type { CallPopOutWindowProps } from "./CallPopOutWindow";
import { documentPiP, type DocumentPiP } from "./document-pip";

// The window's code downloads only when someone reaches for it (hovering the button, or leaving the tab with automatic pop-out
// on), so a call that never floats never pays for it. Until it arrives the window shows the empty stage.
const { Component: CallPopOutWindow, preload } = preloadable(() => import("./CallPopOutWindow").then((module) => module.CallPopOutWindow));

/** Pop the call out automatically when this person switches tabs. On unless they turn it off in the call menu. */
export const useAutoPopOutSetting = storedSetting("chalk_auto_pop_out");

const WINDOW_SIZE = { width: 400, height: 264 };
// Not yet in every TypeScript DOM library; browsers without it throw on registration, which the caller catches.
const ENTER_PICTURE_IN_PICTURE = "enterpictureinpicture" as MediaSessionAction;

export type CallPopOutContent = Omit<CallPopOutWindowProps, "view" | "onBack" | "colorScheme">;

export interface CallPopOut {
  /** The browser can float the call (Chrome and Edge). Safari and Firefox get no pop-out control at all. */
  readonly supported: boolean;
  readonly open: boolean;
  readonly toggle: () => void;
  /** Starts the window's download on intent (pointer or focus on the control), so a manual pop-out draws at once. */
  readonly warm: () => void;
  readonly auto: boolean;
  readonly setAuto: (enabled: boolean) => void;
  /** The floating window's content, rendered into the window while it is open. Place it anywhere in the call's tree. */
  readonly render: (content: CallPopOutContent) => React.ReactNode;
}

type Opened = { readonly view: Window; readonly automatic: boolean };

/**
 * The call's floating window (Document Picture-in-Picture). It opens from the header button, or by itself when the person
 * switches tabs during a live call. An automatic window tucks back in when they return; one they opened stays until closed.
 * Only one Document Picture-in-Picture window exists per tab: the automatic pop-out never replaces another Chalk window (the
 * shared-screen marks preview), and opening that one closes this.
 */
export function useCallPopOut({ live, colorScheme }: { readonly live: boolean; readonly colorScheme: "dark" | "light" }): CallPopOut {
  const [pip] = useState<DocumentPiP | undefined>(() => documentPiP());
  const [auto, setAuto] = useAutoPopOutSetting();
  const [view, setView] = useState<Window | null>(null);
  const opened = useRef<Opened | null>(null);
  const pending = useRef(false);

  const close = useCallback(() => opened.current?.view.close(), []);
  const show = useCallback(
    async (automatic: boolean) => {
      if (!pip || pending.current) return;
      if (opened.current) {
        if (!automatic) close();
        return;
      }
      if (automatic && pip.window) return;
      pending.current = true;
      void preload().catch(() => undefined);
      try {
        const next = await pip.requestWindow(WINDOW_SIZE);
        opened.current = { view: next, automatic };
        next.addEventListener(
          "pagehide",
          () => {
            if (opened.current?.view !== next) return;
            opened.current = null;
            setView(null);
          },
          { once: true },
        );
        next.document.title = "Chalk call";
        // The stage colour until the window's own code arrives and styles it, so a dark call never flashes white.
        next.document.documentElement.style.background = getComputedStyle(document.querySelector("[data-chalk]") ?? document.documentElement).getPropertyValue("--chalk-stage");
        setView(next);
      } catch {
        // Refused (no activation, or the person blocked automatic pop-outs): the call stays in its tab.
      } finally {
        pending.current = false;
      }
    },
    [close, pip],
  );

  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [dom] The browser asks the page to float itself when the person leaves the tab; the handler is released on leave or when turned off.
  useEffect(() => {
    if (!pip || !live || !auto || typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    const session = navigator.mediaSession;
    try {
      session.setActionHandler(ENTER_PICTURE_IN_PICTURE, () => void show(true));
    } catch {
      return;
    }
    return () => {
      try {
        session.setActionHandler(ENTER_PICTURE_IN_PICTURE, null);
      } catch {
        /* The browser dropped support while registered; nothing to release. */
      }
    };
  }, [auto, live, pip, show]);

  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [dom] Back in the tab, an automatic window tucks back in.
  useEffect(() => {
    const returned = () => {
      if (document.visibilityState === "visible" && opened.current?.automatic) close();
    };
    document.addEventListener("visibilitychange", returned);
    return () => document.removeEventListener("visibilitychange", returned);
  }, [close]);

  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [resource] The window belongs to the live call: leaving or losing the call closes it.
  useEffect(() => {
    if (!live) close();
  }, [close, live]);
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [resource] Unmounting the call closes its window.
  useEffect(() => close, [close]);

  const back = useCallback(() => {
    // Focusing the opener from the floating window is allowed with the click's activation.
    window.focus();
    close();
  }, [close]);

  return {
    supported: pip !== undefined,
    open: view !== null,
    toggle: () => void show(false),
    warm: () => void preload().catch(() => undefined),
    auto,
    setAuto,
    // Its own boundary: a window still fetching its code must never suspend the call behind it.
    render: (content) =>
      view
        ? createPortal(
            <Suspense fallback={null}>
              <CallPopOutWindow {...content} view={view} colorScheme={colorScheme} onBack={back} />
            </Suspense>,
            view.document.body,
          )
        : null,
  };
}
