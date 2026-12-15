import type { Toast } from "../toast-stack/ToastStack";
import { useEffect, useRef, useState } from "react";
import { ConnectionRing } from "./ConnectionRing";
import { RECONNECT_NOTICE_MS } from "./use-connection-phase";
import { useElapsedSeconds, useTrueFor } from "../../internal/useTrueFor";

export interface ConnectionStatusProps {
  readonly phase: "reconnecting" | "offline" | "reconnected" | "failed";
  /** When the drop began, by this page's clock. The count on the card starts here, not when the card appears. */
  readonly since: number | null;
  /** Queued chat, named for people ("3 messages"), which will send once the call is back. */
  readonly pending?: string | null;
  readonly onRejoin?: () => void;
  readonly onLeave?: () => void;
  readonly onReportProblem?: () => void;
}

/** After this long offline-or-not, the copy admits it is taking a while. */
const LONG_WAIT_SECONDS = 20;

export const formatElapsed = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

/** One short line for the pill, and a second only when there is chat waiting to send or the wait asks the person to check their network. */
export function reconnectingCopy(phase: "reconnecting" | "offline", seconds: number, pending: string | null | undefined): { readonly title: string; readonly detail: string | null } {
  const hint = phase === "offline" || seconds >= LONG_WAIT_SECONDS ? "Check your Wi-Fi or mobile data" : null;
  const detail = [pending ? `${pending} queued` : null, hint].filter(Boolean).join(" · ") || null;
  return { title: phase === "offline" ? "You’re offline" : hint ? "Still reconnecting…" : "Reconnecting…", detail };
}

/** The return confirmation joins the bottom notices, so it never drops in over a face at the top of the call. */
export function reconnectedToast(awayMs: number): Toast {
  return { id: "connection-back", type: "success", duration: Infinity, message: `Back in the call · Away ${Math.max(1, Math.round(awayMs / 1000))} s` };
}

/**
 * Everything the call says about a lost link. Reconnecting and offline are a small pill under the header that clicks
 * pass through, so the stage and the board stay sharp and a teacher keeps drawing. Only a lost call blurs and
 * desaturates the header and the stage under a veil, with the card at the centre and the dock sharp and usable above
 * it. When the call comes back the blur drops at once and the veil fades over 300ms.
 */
export function ConnectionStatus({ phase, since, pending, onRejoin, onLeave, onReportProblem }: ConnectionStatusProps) {
  const waiting = phase === "reconnecting" || phase === "offline";
  const failed = phase === "failed";
  const due = useTrueFor(waiting, RECONNECT_NOTICE_MS);
  const seconds = useElapsedSeconds(waiting ? since : null);
  // What this outage has shown so far. Rejoin from the lost card brings the pill at once, and the veil stays up through the return so it can lift.
  const [shown, setShown] = useState<"pill" | "lost" | null>(null);
  const showing = failed ? "lost" : waiting ? (due || shown ? "pill" : null) : phase === "reconnected" && shown === "lost" ? "lost" : null;
  if (showing !== shown) setShown(showing);
  const copy = waiting ? reconnectingCopy(phase, seconds, pending) : null;
  return (
    <>
      <style href="chalk-connection-status" precedence="default">
        {STATUS_CSS}
      </style>
      {showing === "lost" ? <div aria-hidden="true" data-lifting={!failed || undefined} className="chalk-connection-dim" /> : null}
      {/* Keyed so the lost dialog mounts fresh: a role that changes on a live node is not announced, a new alertdialog is. */}
      {failed ? (
        <div key="lost" data-part="connection-status" role="alertdialog" aria-labelledby="chalk-connection-lost-title" aria-describedby="chalk-connection-lost-detail" className="chalk-connection-card">
          <FailedContent onRejoin={onRejoin} onLeave={onLeave} onReportProblem={onReportProblem} />
        </div>
      ) : showing === "pill" && copy ? (
        <div key="pill" data-part="connection-status" role="status" className="chalk-connection-pill">
          <ConnectionRing />
          <p>
            <b>{copy.title}</b>{" "}
            <span aria-hidden="true" className="chalk-connection-time">
              {formatElapsed(seconds)}
            </span>
            {copy.detail ? <small>{copy.detail}</small> : null}
          </p>
        </div>
      ) : null}
    </>
  );
}

function FailedContent({ onRejoin, onLeave, onReportProblem }: Pick<ConnectionStatusProps, "onRejoin" | "onLeave" | "onReportProblem">) {
  const content = useRef<HTMLDivElement>(null);
  // The card's own button is what holds focus, so when it goes (Rejoin pressed, or the call returned) focus moves to the dock's Leave button instead of dropping to the page. Focus that was never in the card is left alone.
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [resource] Hand focus to a stable call control when the focused button leaves the page.
  useEffect(() => {
    const card = content.current;
    if (!card) return;
    const frame = card.closest(".chalk-frame");
    let hadFocus = card.contains(document.activeElement);
    const onFocusIn = () => void (hadFocus = true);
    const onFocusOut = (event: FocusEvent) => {
      if (event.relatedTarget instanceof Node && !card.contains(event.relatedTarget)) hadFocus = false;
    };
    // Safari and touch don't focus a button on click or tap, so pressing inside the card counts as having had focus.
    card.addEventListener("pointerdown", onFocusIn);
    card.addEventListener("focusin", onFocusIn);
    card.addEventListener("focusout", onFocusOut);
    return () => {
      card.removeEventListener("pointerdown", onFocusIn);
      card.removeEventListener("focusin", onFocusIn);
      card.removeEventListener("focusout", onFocusOut);
      const active = document.activeElement;
      if (!hadFocus || (active && active !== document.body)) return;
      frame?.querySelector<HTMLElement>('[data-part="dock-region"] button[aria-label="Leave call"]')?.focus();
    };
  }, []);
  return (
    <div ref={content} style={{ display: "contents" }}>
      <h3 id="chalk-connection-lost-title">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7.5v5.5M12 16.5h.01" />
        </svg>
        Connection lost
      </h3>
      <p id="chalk-connection-lost-detail">We couldn’t get you back into the call. It’s still going, so you can rejoin.</p>
      {onRejoin ? (
        <button type="button" autoFocus className="chalk-connection-rejoin" onClick={onRejoin}>
          Rejoin
        </button>
      ) : null}
      {onLeave || onReportProblem ? (
        <div className="chalk-connection-links">
          {onLeave ? (
            <button type="button" onClick={onLeave}>
              Leave call
            </button>
          ) : null}
          {onReportProblem ? (
            <button type="button" onClick={onReportProblem}>
              Report a problem
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

const STATUS_CSS = `.chalk-connection-dim {position:absolute;inset:0;z-index:70;background:color-mix(in srgb, var(--chalk-canvas) 60%, transparent);animation:chalk-connection-veil .3s var(--chalk-ease-out-expo, ease-out) both;}
.chalk-frame:has(.chalk-connection-dim:not([data-lifting])) > :is(.chalk-frame-header, .chalk-frame-stage) {filter:blur(10px) saturate(0);}
.chalk-frame:has(.chalk-connection-dim) > .chalk-frame-dock {z-index:72;}
.chalk-connection-dim[data-lifting] {animation:chalk-connection-veil .3s ease-out reverse forwards;}
@keyframes chalk-connection-veil {from {opacity:0;}}
.chalk-connection-card, .chalk-connection-pill {position:absolute;z-index:71;left:50%;translate:-50%;max-width:calc(100% - 32px);background:var(--chalk-surface);border:1px solid var(--chalk-line);box-shadow:var(--chalk-shadow);color:var(--chalk-text);animation:chalk-connection-veil .3s var(--chalk-ease-out-expo, ease-out) both;}
.chalk-connection-card {top:50%;translate:-50% -50%;width:min(340px, calc(100% - 32px));display:grid;justify-items:center;gap:var(--space-2);padding:var(--space-5) var(--space-6);border-radius:var(--corner-2xl);text-align:center;}
.chalk-connection-pill {top:calc(60px + var(--space-3));width:max-content;display:flex;align-items:center;gap:var(--space-2-5);padding:var(--space-2) var(--space-4) var(--space-2) var(--space-3);border-radius:var(--corner-pill);font-size:var(--type-body-sm);line-height:1.35;}
.chalk-connection-dim.chalk-connection-dim, .chalk-connection-pill.chalk-connection-pill {pointer-events:none;}
.chalk-connection-pill .chalk-connection-ring {width:18px;height:18px;}
.chalk-connection-pill b {font-weight:600;}
.chalk-connection-pill small {display:block;color:var(--chalk-muted-text);font-size:inherit;}
.chalk-connection-time {color:var(--chalk-muted-text);font-variant-numeric:tabular-nums;}
.chalk-connection-card h3 {display:flex;gap:var(--space-2-5);align-items:center;font-size:var(--type-lead);font-weight:600;line-height:1.3;}
.chalk-connection-card p {color:var(--chalk-muted-text);font-size:var(--type-body-sm);line-height:1.45;text-wrap:balance;}
.chalk-connection-card h3 svg {flex:none;color:var(--chalk-muted-text);}
.chalk-connection-rejoin {justify-self:stretch;height:44px;margin-top:var(--space-2);border-radius:var(--corner-pill);background:var(--chalk-text);color:var(--chalk-canvas);font-size:var(--type-body);font-weight:600;}
.chalk-connection-links {display:flex;flex-wrap:wrap;justify-content:center;gap:var(--space-1) var(--space-2);}
.chalk-connection-links button {min-height:36px;padding:0 var(--space-3);border-radius:var(--corner-pill);color:var(--chalk-muted-text);font-size:var(--type-body-sm);font-weight:500;}
.chalk-connection-links button:hover {background:var(--chalk-hover);color:var(--chalk-text);}
.chalk-connection-card button {outline:none;box-shadow:none;}
.chalk-connection-card button:focus-visible {outline:2px solid var(--chalk-text);outline-offset:2px;}
@media (prefers-reduced-motion: reduce) {.chalk-connection-dim,.chalk-connection-dim[data-lifting],.chalk-connection-card,.chalk-connection-pill {animation-duration:.01s;}}
[data-connection-lost] [data-part="dock-region"] button:not([aria-label="Leave call"]) {opacity:.38;pointer-events:none;}
`;
