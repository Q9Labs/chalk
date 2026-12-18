"use client";

import React, { useEffect, useRef, useState, type ReactNode } from "react";
import { chalkThemeStyle, type ChalkTheme } from "../../theme";
import { usePrefersReducedMotion } from "@q9labsai/chalk-whiteboard/media-query";
import { CallEventIcon } from "../toast-stack/CallEventIcon";
import { ChalkButton } from "../chalk-ui";
import { Avatar } from "../atomic/Avatar";
import { ShellIcon } from "../control-bar/ShellIcon";
import { cn } from "../../utils/cn";
import { LobbyParticipants, type LobbyParticipant } from "../lobby/LobbyParticipants";

export interface CallLimboProps {
  readonly spaceName?: string;
  readonly message: string;
  readonly detail?: string;
  readonly recorded?: boolean;
  /** Privacy-limited people already in the call, shown before the joiner enters. */
  readonly participants?: readonly LobbyParticipant[];
  /** Who the guest will appear as, shown under the detail line while they wait. */
  readonly joiningAs?: string;
  /** A neutral symbol for a request that ended, so declined and expired look different from waiting before they are read. */
  readonly glyph?: "declined" | "expired";
  readonly action?: { readonly label: string; readonly onClick: () => void; readonly disabled?: boolean };
  /** A second, quieter way forward beside `action`, such as asking again after a refusal. `action` then becomes the solid one. */
  readonly secondaryAction?: { readonly label: string; readonly onClick: () => void; readonly disabled?: boolean };
  readonly children?: ReactNode;
  /** Overlay the admitted call instead of rendering the privacy-safe stand-in. */
  readonly overlay?: boolean;
  readonly active?: boolean;
  /** Start covered when the real call first replaces the stand-in. */
  readonly initiallyCovered?: boolean;
  readonly theme?: ChalkTheme;
  readonly blocking?: boolean;
  /** Extra classes for the message card, such as a fixed width around a form. */
  readonly className?: string;
}

/** One surface for joining, admission and connection recovery. Never renders participant data. */
export function CallLimbo({ spaceName = "Call", message, detail, action, secondaryAction, children, joiningAs, glyph, overlay = false, active = true, initiallyCovered = false, theme, recorded = false, participants = [], blocking = true, className }: CallLimboProps): React.JSX.Element {
  const layerRef = useRef<HTMLDivElement>(null);
  const reducedMotion = usePrefersReducedMotion();
  const [covered, setCovered] = useState(active || initiallyCovered);
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [animation] Stage the cover transition across two browser frames; cancel both frames on replacement.
  useEffect(() => {
    let nextFrame = 0;
    const frame = requestAnimationFrame(() => {
      nextFrame = requestAnimationFrame(() => setCovered(active));
    });
    return () => {
      cancelAnimationFrame(frame);
      cancelAnimationFrame(nextFrame);
    };
  }, [active]);
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [dom] Apply overlay inertness, blur and focus to mounted siblings; restore their previous values on cleanup.
  useEffect(() => {
    if (!overlay || !active || !layerRef.current) return;
    const root = layerRef.current.closest("[data-chalk]");
    if (!root) return;
    const previousFocus = document.activeElement;
    const siblings: { element: HTMLElement; inert: boolean; filter: string }[] = [];
    let branch: HTMLElement = layerRef.current;
    while (branch !== root && branch.parentElement) {
      for (const sibling of branch.parentElement.children) {
        if (sibling !== branch && sibling instanceof HTMLElement) {
          siblings.push({ element: sibling, inert: sibling.inert, filter: sibling.style.filter });
          if (blocking) sibling.inert = true;
          if (!blocking) sibling.style.filter = root.getAttribute("data-chalk-theme") === "light" ? "blur(10px) grayscale(.75)" : "blur(10px) grayscale(.75) brightness(.6)";
        }
      }
      branch = branch.parentElement;
    }
    if (blocking) layerRef.current.focus({ preventScroll: true });
    return () => {
      for (const { element, inert, filter } of siblings) {
        if (blocking) element.inert = inert;
        element.style.filter = filter;
      }
      if (blocking && previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, [active, blocking, overlay]);
  const stacked = blocking && (glyph ?? (children ? "name" : message.endsWith("…") ? "entering" : detail && action ? "waiting" : null));
  const layer = (
    <div
      ref={layerRef}
      tabIndex={-1}
      data-call-limbo
      data-covered={covered}
      aria-hidden={!active}
      className={cn("absolute inset-0 z-50 flex items-center justify-center px-6 text-[var(--chalk-app-text)]", blocking && (overlay ? "bg-[var(--chalk-app-canvas)]" : "bg-[color-mix(in_srgb,var(--chalk-app-canvas)_45%,transparent)]"))}
      style={{
        pointerEvents: active && blocking ? "auto" : "none",
        opacity: covered ? 1 : 0,
        transition: reducedMotion ? "none" : "opacity 220ms cubic-bezier(.2,.8,.2,1)",
      }}
    >
      <div
        data-part={active ? "limbo-message" : undefined}
        style={{ borderRadius: "var(--corner-2xl)" }}
        className={cn("flex max-w-full flex-col items-center gap-2 rounded-2xl border border-[var(--chalk-line)] bg-[var(--chalk-surface)] px-7 py-(--space-6) text-center", stacked && "w-[340px] py-8", className)}
      >
        {stacked ? (
          <span aria-hidden="true" className="mb-1 flex h-8 items-center text-[var(--chalk-soft-text)] [&>svg]:h-8 [&>svg]:w-8">
            {stacked === "name" ? <CallEventIcon kind="host" /> : null}
            {stacked === "waiting" ? <CallEventIcon kind="hand" /> : null}
            {stacked === "declined" ? <ShellIcon name="declined" /> : null}
            {stacked === "expired" ? <ShellIcon name="clock" /> : null}
            {stacked === "entering" ? <span className="h-7 w-7 animate-spin rounded-full border-2 border-[var(--chalk-line-strong)] border-t-[var(--chalk-text)] motion-reduce:animate-none" /> : null}
          </span>
        ) : null}
        {message ? (
          <p role={active ? "status" : undefined} className={cn("flex items-center gap-2.5 font-semibold", stacked ? "text-(length:--type-lead)" : "text-(length:--type-lead)")}>
            {message.endsWith("…") && !stacked ? <span aria-hidden="true" className="h-[18px] w-[18px] animate-spin rounded-full border-2 border-[var(--chalk-line-strong)] border-t-[var(--chalk-text)] motion-reduce:animate-none" /> : null}
            {message}
          </p>
        ) : null}
        {detail ? <p className="text-sm leading-[1.4] text-[var(--chalk-soft-text)]">{detail}</p> : null}
        {joiningAs ? (
          <span className="mt-3 flex items-center gap-2 text-sm text-[var(--chalk-muted-text)]">
            <Avatar name={joiningAs} size="xs" generated animated={false} />
            <span>
              Joining as{" "}
              <b dir="auto" className="font-semibold text-[var(--chalk-text)]">
                {joiningAs}
              </b>
            </span>
          </span>
        ) : null}
        <LobbyParticipants participants={participants} />
        <RecordedNotice recorded={recorded} />
        {stacked === "waiting" ? (
          <span aria-hidden="true" className="mt-3 flex gap-1.5">
            {[0, 1, 2].map((dot) => (
              <span key={dot} className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--chalk-muted-text)] motion-reduce:animate-none" style={{ animationDelay: `${dot * 200}ms` }} />
            ))}
          </span>
        ) : null}
        {children}
        <LimboActions action={action} secondaryAction={secondaryAction} stacked={Boolean(stacked)} />
      </div>
    </div>
  );
  if (overlay) return layer;
  return (
    <div data-chalk data-chalk-theme={theme?.colorScheme ?? "dark"} className="chalk-root relative h-full min-h-0 w-full overflow-hidden bg-[var(--chalk-app-canvas)]" style={{ ...chalkThemeStyle(theme), fontSize: "var(--type-body)", lineHeight: 1.4 }}>
      <StandInCall spaceName={spaceName} />
      {layer}
    </div>
  );
}

/** The call as it will look, with nothing real in it: the header with the call name, one empty tile and the dock outline, under a static blur. */
function StandInCall({ spaceName }: { readonly spaceName: string }) {
  return (
    <div aria-hidden="true" inert className="absolute inset-0 flex flex-col gap-3 p-5 [filter:blur(18px)]">
      <div className="flex h-10 items-center justify-between">
        <span className="text-(length:--type-body-lg) font-semibold text-[var(--chalk-text)]">{spaceName}</span>
        <span className="h-10 w-20 rounded-full bg-[var(--chalk-raised)]" />
      </div>
      <div className="min-h-0 flex-1 rounded-[var(--corner-2xl)] bg-[var(--chalk-tile)]" />
      <div className="flex h-14 items-center justify-center gap-2">
        {[0, 1, 2, 3, 4].map((slot) => (
          <span key={slot} className="h-12 w-12 rounded-full bg-[var(--chalk-raised)]" />
        ))}
      </div>
    </div>
  );
}

/** The recording line arrives with the call details, so it opens its row instead of popping in. */
function RecordedNotice({ recorded }: { readonly recorded: boolean }) {
  return (
    <div aria-hidden={!recorded} className="grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none" style={{ gridTemplateRows: recorded ? "1fr" : "0fr", opacity: recorded ? 1 : 0 }}>
      <p className="flex min-h-0 items-center gap-1.5 overflow-hidden pt-1 text-xs leading-[1.4] text-[var(--chalk-muted-text)]">
        <span className="[&>svg]:h-3.5 [&>svg]:w-3.5">
          <CallEventIcon kind="recording" error />
        </span>
        This call is recorded. By joining, you agree to be recorded.
      </p>
    </div>
  );
}

/** The way forward under the message. With a second action, `action` is the solid button and the second sits beside it, quieter. */
function LimboActions({ action, secondaryAction, stacked }: Pick<CallLimboProps, "action" | "secondaryAction"> & { readonly stacked: boolean }) {
  if (!action) return null;
  if (!secondaryAction) {
    return (
      <ChalkButton className={cn("mt-6 !h-11", stacked && "w-full")} variant="outline" onClick={action.onClick} disabled={action.disabled}>
        {action.label}
      </ChalkButton>
    );
  }
  return (
    <span className={cn("mt-6 flex gap-2", stacked && "w-full")}>
      <ChalkButton className="!h-11 flex-1" variant="outline" onClick={secondaryAction.onClick} disabled={secondaryAction.disabled}>
        {secondaryAction.label}
      </ChalkButton>
      <ChalkButton className="!h-11 flex-1" variant="solid" onClick={action.onClick} disabled={action.disabled}>
        {action.label}
      </ChalkButton>
    </span>
  );
}
