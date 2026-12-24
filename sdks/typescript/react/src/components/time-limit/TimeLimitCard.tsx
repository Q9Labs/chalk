import { useEffect, useState } from "react";
import { formatDuration } from "../space-header/space-header-contract";

export interface TimeLimitCardProps {
  /** Seconds until the call ends for everyone. */
  readonly seconds: number;
  /** What this person can do about it, such as "The host can extend this call." */
  readonly message: string;
  /** Adds time, for the person who can. Absent for everyone else. */
  readonly action?: { readonly label: string; readonly onClick: () => void };
  readonly onDismiss: () => void;
}

/**
 * What a screen reader says about the time limit. The count on screen ticks every second, so it stays out of the live
 * region and only this line is read: once when the bar appears and again when it turns urgent.
 */
export function timeLimitAnnouncement(seconds: number): string {
  return seconds <= 60 ? "Less than a minute left in this call." : "Less than 5 minutes left in this call.";
}

/** The bar drains over the last five minutes. */
const WINDOW_SECONDS = 300;

/**
 * The last five minutes of a time-limited call: a bar under the header that stays until it is closed or time is added.
 * It turns red in the last minute, and closing it at five minutes still brings it back for that last minute.
 */
export function TimeLimitCard({ seconds, message, action, onDismiss }: TimeLimitCardProps) {
  const urgent = seconds <= 60;
  const left = Math.min(1, seconds / WINDOW_SECONDS);
  return (
    <>
      <TimeLimitStyles />
      <section data-part="time-limit-bar" data-urgent={urgent || undefined} className="chalk-time-bar" aria-label="Call time limit">
        <span key={urgent ? "urgent" : "soon"} className="sr-only" role={urgent ? "alert" : "status"}>
          {timeLimitAnnouncement(seconds)}
        </span>
        <svg className="chalk-time-bar-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5l3 2" />
        </svg>
        <p className="chalk-time-bar-text">
          <span className="chalk-time-bar-title">
            Call ends in <time className="chalk-time-bar-count">{formatDuration(seconds)}</time>
          </span>
          <span className="chalk-time-bar-detail">{message}</span>
        </p>
        {action ? (
          <button type="button" className="chalk-pill-button chalk-time-bar-action" data-chalk-variant="solid" onClick={action.onClick}>
            {action.label}
          </button>
        ) : null}
        <button type="button" className="chalk-dismiss chalk-time-bar-close" aria-label="Dismiss" onClick={onDismiss}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m6 6 12 12M6 18 18 6" />
          </svg>
        </button>
        <span className="chalk-time-bar-track" aria-hidden="true">
          <span style={{ transform: `scaleX(${left})` }} />
        </span>
      </section>
    </>
  );
}

/**
 * What a closed bar leaves for the host: a small clock beside the header timer. Hovering, focusing or tapping it slides out
 * the add-time button, so someone who closed the bar and changed their mind is one move away from more time.
 * A touch opens it on the first tap and adds time on the second, so a stray tap never extends the call.
 */
export function TimeLimitChip({ seconds, action }: { readonly seconds: number; readonly action: { readonly label: string; readonly onClick: () => void } }) {
  // How it opened: a mouse closes it by leaving and the keyboard by moving on, so only a tap needs the timer below.
  const [openedBy, setOpenedBy] = useState<"mouse" | "keyboard" | "tap" | null>(null);
  const open = openedBy !== null;
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [timer] A chip opened by a tap folds again after a few seconds untouched.
  useEffect(() => {
    if (openedBy !== "tap") return;
    const timer = setTimeout(() => setOpenedBy(null), 5000);
    return () => clearTimeout(timer);
  }, [openedBy]);
  return (
    <>
      <TimeLimitStyles />
      <button
        type="button"
        data-part="time-limit-chip"
        className="chalk-time-chip"
        data-open={open || undefined}
        data-urgent={seconds <= 60 || undefined}
        aria-label={`${action.label}. Call ends in ${formatDuration(seconds)}.`}
        onPointerEnter={(event) => {
          if (event.pointerType === "mouse") setOpenedBy("mouse");
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === "mouse") setOpenedBy(null);
        }}
        // Only keyboard focus opens it: a tap focuses the button too, and that tap must open the chip, not add time.
        onFocus={(event) => {
          if (event.currentTarget.matches(":focus-visible")) setOpenedBy("keyboard");
        }}
        onBlur={() => setOpenedBy(null)}
        onClick={() => {
          if (!open) setOpenedBy("tap");
          else action.onClick();
        }}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5l3 2" />
        </svg>
        <span className="chalk-time-chip-label" aria-hidden="true">
          <span>{action.label}</span>
        </span>
      </button>
    </>
  );
}

function TimeLimitStyles() {
  return (
    <style href="chalk-time-limit" precedence="default">
      {TIME_LIMIT_CSS}
    </style>
  );
}

const TIME_LIMIT_CSS = `
/*
 * The bar lives in the header band, between the call name and the people button, so it never covers a shared screen,
 * the board or a camera. It stays in view when the header fades on an idle call.
 * A call too narrow for that pushes the stage down by the bar's height instead of laying the bar over it.
 */
.chalk-time-bar {
  --chalk-time-tone: var(--chalk-warning);
  position: absolute;
  top: 8px;
  left: 50%;
  translate: -50% 0;
  z-index: 46;
  box-sizing: border-box;
  height: 44px;
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: 0 var(--space-1-5) 0 var(--space-4);
  overflow: hidden;
  background: var(--chalk-popover);
  border: 1px solid var(--chalk-line-strong);
  border-radius: var(--corner-pill);
  box-shadow: var(--elevation-toast);
  color: var(--chalk-text);
  white-space: nowrap;
  animation: tin var(--chalk-motion-toast);
}
.chalk-time-bar[data-urgent] {
  --chalk-time-tone: var(--chalk-danger-text);
}
.chalk-time-bar-icon {
  flex: none;
  color: var(--chalk-time-tone);
}
.chalk-time-bar-text {
  margin: 0;
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  font-size: var(--type-body-sm);
}
.chalk-time-bar-title {
  font-weight: 600;
}
.chalk-time-bar-count {
  display: inline-block;
  min-width: 3.4ch;
  color: var(--chalk-time-tone);
  font-variant-numeric: tabular-nums;
}
.chalk-time-bar-detail {
  color: var(--chalk-muted-text);
}
.chalk-time-bar-action {
  flex: none;
  height: 32px;
}
.chalk-time-bar-close {
  flex: none;
  width: 32px;
  height: 32px;
  margin-left: calc(var(--space-2) * -1);
}
.chalk-time-bar:not(:has(.chalk-time-bar-action)) .chalk-time-bar-close {
  margin-left: 0;
}
.chalk-time-bar-track {
  position: absolute;
  left: 22px;
  right: 22px;
  bottom: 0;
  height: 2px;
  border-radius: var(--corner-pill);
  background: var(--chalk-line);
}
.chalk-time-bar-track > span {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--chalk-time-tone);
  transform-origin: left;
  transition: transform 1s linear;
}
@media (prefers-reduced-motion: reduce) {
  .chalk-time-bar-track > span { transition: none; }
}
/* The call name gives way to the bar instead of running under it. */
.chalk-frame:has(.chalk-time-bar) .chalk-header-title {
  max-width: calc(50% - 236px);
}
.chalk-time-chip {
  --chalk-time-tone: var(--chalk-warning);
  flex: none;
  display: inline-flex;
  align-items: center;
  height: 32px;
  padding: 0 var(--space-2);
  border-radius: var(--corner-pill);
  background: color-mix(in srgb, var(--chalk-time-tone) 14%, transparent);
  color: var(--chalk-time-tone);
  font-size: var(--type-body-sm);
  font-weight: 600;
  white-space: nowrap;
  animation: chalk-time-chip-in 280ms cubic-bezier(0.2, 0.8, 0.2, 1);
  transition: background-color 160ms ease-out;
}
.chalk-time-chip[data-urgent] {
  --chalk-time-tone: var(--chalk-danger-text);
}
.chalk-time-chip[data-open] {
  background: color-mix(in srgb, var(--chalk-time-tone) 22%, transparent);
}
.chalk-time-chip > svg {
  flex: none;
}
/* The label slides out from behind the clock: its track grows from nothing to its own width. */
.chalk-time-chip-label {
  display: grid;
  grid-template-columns: 0fr;
  transition: grid-template-columns 240ms cubic-bezier(0.2, 0.8, 0.2, 1);
}
.chalk-time-chip-label > span {
  min-width: 0;
  overflow: hidden;
  opacity: 0;
  translate: -6px 0;
  transition: opacity 160ms ease-out, translate 240ms cubic-bezier(0.2, 0.8, 0.2, 1);
}
.chalk-time-chip[data-open] .chalk-time-chip-label {
  grid-template-columns: 1fr;
}
.chalk-time-chip[data-open] .chalk-time-chip-label > span {
  padding-left: var(--space-1-5);
  opacity: 1;
  translate: 0 0;
}
@keyframes chalk-time-chip-in {
  from { opacity: 0; translate: 24px 0; scale: 0.9; }
}
@media (prefers-reduced-motion: reduce) {
  .chalk-time-chip, .chalk-time-chip-label, .chalk-time-chip-label > span { animation: none; transition: none; }
}
@container chalk-call (max-width: 1080px) {
  .chalk-time-bar-detail { display: none; }
  .chalk-frame:has(.chalk-time-bar) .chalk-header-title { max-width: calc(50% - 160px); }
}
/* Too narrow to share the header: the bar takes its own row under it and the stage and notices move down to make room. */
@container chalk-call (max-width: 880px) {
  .chalk-time-bar {
    top: 60px;
  }
  .chalk-frame:has(.chalk-time-bar) .chalk-header-title { max-width: none; }
  .chalk-frame.chalk-frame:has(.chalk-time-bar) .chalk-stage-layout {
    top: 112px;
  }
  .chalk-frame:has(.chalk-time-bar) .chalk-toasts {
    --chalk-toast-top: 112px;
  }
}
@container chalk-call (max-width: 640px) {
  .chalk-time-bar {
    top: 52px;
    left: 8px;
    right: 8px;
    translate: none;
    justify-content: flex-start;
  }
  .chalk-time-bar-text { flex: 1; }
  /* The phone header spreads its title row apart; keep the chip beside the timer it belongs to. */
  .chalk-time-chip { margin-right: auto; }
  .chalk-frame.chalk-frame:has(.chalk-time-bar) .chalk-stage-layout {
    top: 104px;
  }
  .chalk-frame:has(.chalk-time-bar) .chalk-toasts {
    --chalk-toast-top: 104px;
  }
}
`;
