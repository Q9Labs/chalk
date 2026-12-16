import { Suspense, useCallback, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { SpaceClient } from "@q9labsai/chalk-client";
import { SpaceClientContext } from "../../bindings/context";
import { preloadable } from "../../internal/preloadable";
import { storedSetting } from "../../internal/stored-setting";
import { documentPiP, type DocumentPiP } from "./document-pip";
import type { SpaceViewPopOutContent } from "./SpaceViewPopOutWindow";

// The window's code downloads only when someone reaches for it (hovering the button, or leaving the tab with automatic pop-out
// on), so a call that never floats never pays for it. Until it arrives the window shows the empty stage.
const { Component: SpaceViewPopOutWindow, preload } = preloadable(() => import("./SpaceViewPopOutWindow").then((module) => module.SpaceViewPopOutWindow));

/** Pop the call out automatically when this person switches tabs. On unless they turn it off in the call menu. */
export const useAutoPopOutSetting = storedSetting("chalk_auto_pop_out");

const WINDOW_SIZE = { width: 400, height: 264 };
// Not yet in every TypeScript DOM library; browsers without it throw on registration, which the caller catches.
const ENTER_PICTURE_IN_PICTURE = "enterpictureinpicture" as MediaSessionAction;

/**
 * Registers or releases the browser's request to float the call when the person leaves the tab. Chrome floats only a tab
 * that captures, so the muted microphone stays open only while the browser accepted a handler, never where it refused one:
 * an open microphone there would keep the OS indicator on for nothing. Never throws.
 */
function offerAutomaticPopOut(media: SpaceClient["media"] | undefined, handler: (() => void) | null): void {
  try {
    navigator.mediaSession.setActionHandler(ENTER_PICTURE_IN_PICTURE, handler);
  } catch {
    // A browser without a media session or automatic picture-in-picture throws here; the button still works.
    handler = null;
  }
  media?.holdMicrophone(!!handler);
}

export type CallPopOutContent = SpaceViewPopOutContent;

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

/**
 * The call's floating window (Document Picture-in-Picture). It opens from the header button, or by itself when the person
 * switches tabs during a live call. An automatic window tucks back in when they return; one they opened stays until closed.
 * Only one Document Picture-in-Picture window exists per tab: the automatic pop-out never replaces another Chalk window (the
 * shared-screen marks preview), and opening that one closes this.
 */
export function useCallPopOut({ live, colorScheme }: { readonly live: boolean; readonly colorScheme: "dark" | "light" }): CallPopOut {
  const media = useContext(SpaceClientContext)?.media;
  const [pip] = useState<DocumentPiP | undefined>(() => documentPiP());
  const [auto, setAuto] = useAutoPopOutSetting();
  const [view, setView] = useState<Window | null>(null);
  const opened = useRef<Window | null>(null);
  const pending = useRef(false);

  const close = useCallback(() => opened.current?.close(), []);
  const show = useCallback(
    async (automatic: boolean) => {
      if (!pip || pending.current) return;
      if (opened.current) {
        if (!automatic) close();
        return;
      }
      // Only a live call floats, and the automatic pop-out never replaces another Chalk window.
      if (!live || (automatic && pip.window)) return;
      pending.current = true;
      void preload().catch(() => undefined);
      try {
        const next = await pip.requestWindow(WINDOW_SIZE);
        opened.current = next;
        const returned = () => {
          if (document.visibilityState === "visible") next.close();
        };
        // Back in the tab, a window that opened by itself tucks back in; one the person opened stays until they close it.
        if (automatic) document.addEventListener("visibilitychange", returned);
        next.addEventListener(
          "pagehide",
          () => {
            document.removeEventListener("visibilitychange", returned);
            if (opened.current !== next) return;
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
    [close, live, pip],
  );

  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [subscription] While the call is live, the browser may float it when the person leaves the tab, as long as automatic pop-out stays on; leaving, losing or unmounting the call releases that and closes the window.
  useEffect(() => {
    if (!pip || !live) return;
    const follow = () => offerAutomaticPopOut(media, useAutoPopOutSetting.read() ? () => void show(true) : null);
    follow();
    const stopFollowing = useAutoPopOutSetting.subscribe(follow);
    return () => {
      stopFollowing();
      offerAutomaticPopOut(media, null);
      close();
    };
  }, [close, live, media, pip, show]);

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
              <SpaceViewPopOutWindow {...content} live={live} view={view} colorScheme={colorScheme} onBack={back} />
            </Suspense>,
            view.document.body,
          )
        : null,
  };
}
