import PictureInPictureExitIcon from "@hugeicons/core-free-icons/PictureInPictureExitIcon";
import { HugeiconsIcon } from "@hugeicons/react";
import type { Reaction } from "@q9labsai/chalk-client";
import { DEFAULT_QUICK_REACTIONS } from "@q9labsai/chalk-ui/reactions";
import { useCallback, useRef, useState } from "react";
import { EMOJI_MOVE } from "../composite/ReactionTray";
import { MediaGlyph, ShellIcon } from "../control-bar/ShellIcon";

export interface PopOutMediaControl {
  readonly on: boolean;
  /** The device is starting. The glyph traces its outline like the dock's, and a press cancels the start. */
  readonly busy: boolean;
  /** Absent while the device cannot be switched, such as before the call is live. */
  readonly onToggle?: () => void;
}

/** The call's quick reactions, sent through the same handler as the dock's tray. Absent when this person cannot react. */
export interface PopOutReactions {
  readonly onSelect: (reaction: Reaction) => void;
  readonly handRaised: boolean;
  /** Absent when this call has no raised hands or this person cannot raise one. */
  readonly onToggleHand?: () => void;
}

interface PopOutControlsProps {
  readonly view: Window;
  readonly microphone: PopOutMediaControl;
  readonly camera: PopOutMediaControl;
  readonly reactions?: PopOutReactions;
  readonly tray: ReturnType<typeof useTray>;
  readonly onBack: () => void;
  readonly onLeave?: () => void;
}

/** The window's dock: the call dock's own buttons, glyphs and reactions tray, in the dock's order. */
export function PopOutControls({ view, microphone, camera, reactions, tray, onBack, onLeave }: PopOutControlsProps): React.JSX.Element {
  return (
    <div className="chalk-po-controls chalk-shell-dock" role="toolbar" aria-label="Call controls">
      {reactions && tray.open ? <ReactionTray view={view} reactions={reactions} onClose={tray.close} /> : null}
      <MediaButton kind="mic" control={microphone} />
      <MediaButton kind="cam" control={camera} />
      {reactions ? <ReactionsButton handRaised={reactions.handRaised} open={tray.open} onToggle={tray.toggle} /> : null}
      <button type="button" className="chalk-po-button" aria-label="Back to call tab" title="Back to call tab" onClick={onBack}>
        <HugeiconsIcon icon={PictureInPictureExitIcon} size={20} aria-hidden="true" />
      </button>
      {onLeave ? (
        <button type="button" className="chalk-po-button" data-leave="" aria-label="Leave call" title="Leave call" onClick={onLeave}>
          <ShellIcon name="hang" size={22} />
        </button>
      ) : null}
    </div>
  );
}

/** The dock's reactions button: the smile turns into a waving hand on an amber circle while this person's hand is up. */
function ReactionsButton({ handRaised, open, onToggle }: { readonly handRaised: boolean; readonly open: boolean; readonly onToggle: () => void }) {
  return (
    <button type="button" className="chalk-po-button chalk-shell-reactions-button" data-reactions-trigger="" data-hand-raised={handRaised || undefined} aria-label={handRaised ? "Reactions, hand raised" : "Reactions"} title="Reactions" aria-expanded={open} onClick={onToggle}>
      <ShellIcon name="smile" className="chalk-shell-reactions-smile" />
      <ShellIcon name="hand" className="chalk-shell-reactions-hand" />
    </button>
  );
}

/**
 * Whether the reaction tray is open. Escape, or a press in the window outside the tray and its button, closes it; Escape
 * hands focus back to the reactions button, as the call's tray does.
 */
export function useTray(view: Window, available: boolean) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return {
    open: available && open,
    close,
    toggle: () => setOpen((current) => !current),
    onKeyDown: (event: React.KeyboardEvent) => {
      if (event.key !== "Escape" || !open) return;
      close();
      view.document.querySelector<HTMLButtonElement>("[data-reactions-trigger]")?.focus();
    },
    onPointerDown: (event: React.PointerEvent) => {
      if (!(event.target as Element).closest(".chalk-shell-reactions, [data-reactions-trigger]")) close();
    },
  };
}

/** The dock's microphone or camera toggle, drawn with the dock's glyph and motion: the slash, and the trace while it starts. */
function MediaButton({ kind, control }: { readonly kind: "mic" | "cam"; readonly control: PopOutMediaControl }) {
  const mic = kind === "mic";
  const noun = mic ? "microphone" : "camera";
  const label = control.busy ? `Cancel connecting ${noun}` : mic ? (control.on ? "Mute microphone" : "Unmute microphone") : control.on ? "Turn off camera" : "Turn on camera";
  return (
    <button type="button" className="chalk-po-button" data-off={(!control.on && !control.busy) || undefined} aria-pressed={control.on} aria-busy={control.busy} aria-label={label} title={control.busy ? `Connecting ${noun}…` : label} disabled={!control.onToggle} onClick={control.onToggle}>
      <MediaGlyph kind={kind} slashed={!control.on} busy={control.busy} size={20} />
    </button>
  );
}

/**
 * The call's reactions tray, drawn by the call's own sheet: the labelled raise-hand pill, a divider, then the six quick
 * reactions, each with its hover move. A narrow window wraps it to two rows like the phone tray. Focus lands on the first
 * button; arrow keys, Home and End move along it.
 */
function ReactionTray({ view, reactions, onClose }: { readonly view: Window; readonly reactions: PopOutReactions; readonly onClose: () => void }) {
  // Focus lands on the first button once, as the tray opens. A stable callback, so a re-render (someone speaks or joins)
  // never pulls focus back from the button the keyboard moved to.
  const focusFirst = useCallback((row: HTMLDivElement | null) => row?.querySelector("button")?.focus(), []);
  const move = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const buttons = [...event.currentTarget.querySelectorAll("button")];
    const at = buttons.indexOf(view.document.activeElement as HTMLButtonElement);
    const next = event.key === "ArrowRight" ? at + 1 : event.key === "ArrowLeft" ? at - 1 : event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    buttons[(next + buttons.length) % buttons.length]?.focus();
  };
  const choose = (action: () => void) => () => {
    action();
    onClose();
  };
  return (
    <div className="chalk-po-tray">
      {/* The window's sheet stills the entry under reduced motion, as the call's does. */}
      <div ref={focusFirst} className="chalk-shell-reactions chalk-shell-reactions-enter" role="toolbar" aria-label="Reactions" onKeyDown={move}>
        {reactions.onToggleHand ? (
          <>
            <button type="button" className="chalk-shell-raise" aria-pressed={reactions.handRaised} onClick={choose(reactions.onToggleHand)}>
              <ShellIcon name="hand" size={18} />
              {reactions.handRaised ? "Lower hand" : "Raise hand"}
            </button>
            <span className="chalk-shell-rule" role="separator" aria-orientation="vertical" />
          </>
        ) : null}
        {DEFAULT_QUICK_REACTIONS.map((emoji) => (
          <button key={emoji} type="button" className="chalk-shell-emoji" data-move={EMOJI_MOVE.get(emoji) ?? "pop"} aria-label={`React with ${emoji}`} onClick={choose(() => reactions.onSelect(emoji))}>
            <span aria-hidden="true">{emoji}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

const CONTROLS_IDLE_MS = 2500;

/** Whether the dock shows: while the pointer moves or the keyboard is in the window, and for 2.5s after, like the call's own dock. */
export function useControls(view: Window) {
  const [shown, setShown] = useState(false);
  const rest = useRef<number | undefined>(undefined);
  const focusInControls = () => Boolean(view.document.activeElement?.closest(".chalk-po-controls"));
  const show = () => {
    setShown(true);
    view.clearTimeout(rest.current);
    rest.current = view.setTimeout(() => setShown(focusInControls()), CONTROLS_IDLE_MS);
  };
  const leave = () => {
    view.clearTimeout(rest.current);
    setShown(focusInControls());
  };
  return { shown, wake: { onPointerMove: show, onPointerDown: show, onKeyDown: show, onFocus: show, onPointerLeave: leave } };
}
