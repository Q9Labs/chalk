import { useEffect, useState } from "react";
import { formatDuration } from "../space-header/space-header-contract";
import { TimeLimitStyles } from "./time-limit-styles";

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
