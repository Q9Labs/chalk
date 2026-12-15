import PictureInPictureExitIcon from "@hugeicons/core-free-icons/PictureInPictureExitIcon";
import { HugeiconsIcon } from "@hugeicons/react";
import { FLOATING_PUBLICATION_ATTRIBUTE, type Reaction } from "@q9labsai/chalk-client";
import { DEFAULT_QUICK_REACTIONS } from "@q9labsai/chalk-ui/reactions";
import { Facehash } from "@q9labsai/facehash/react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useMirrorSetting } from "../../internal/useMirrorSetting";
import { MediaGlyph, ShellIcon } from "../control-bar/ShellIcon";
import type { Participant } from "../participant-grid/ParticipantGrid";
import { StageIcon } from "../stage/StageIcon";
import { useVideoTrack } from "../participant-tile/useVideoTrack";
import { popOutSubject, type PopOutSubject } from "./pop-out-subject";
import { POP_OUT_CSS, POP_OUT_TOKENS } from "./pop-out-styles";
import { styleWindow } from "./style-window";

export interface PopOutAvatar {
  readonly initials: string;
  readonly facehashColors?: readonly string[];
}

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

export interface CallPopOutWindowProps {
  /** The floating window the content draws in; its pointer and key events drive the controls. */
  readonly view: Window;
  /** The call's theme; a change re-reads its tokens into the window. */
  readonly colorScheme: "dark" | "light";
  readonly tiles: readonly Participant[];
  readonly pinnedId: string | null;
  readonly microphone: PopOutMediaControl;
  readonly camera: PopOutMediaControl;
  readonly reactions?: PopOutReactions;
  /**
   * How a person without a camera or photo is drawn: a generated face in these colours, or their initials when colours are
   * absent. The call passes it in, so this lazily loaded window shares the call's avatar code instead of carrying a copy.
   */
  readonly avatar: (name: string) => PopOutAvatar;
  readonly onBack: () => void;
  readonly onLeave?: () => void;
}

// The controls stay this long after the pointer last moved, like the call's own header and dock.
const CONTROLS_IDLE_MS = 2500;

export function CallPopOutWindow({ view, colorScheme, tiles, pinnedId, microphone, camera, reactions, avatar, onBack, onLeave }: CallPopOutWindowProps): React.JSX.Element {
  // Who was shown last, so a quiet room keeps them instead of jumping.
  const [previousId, setPreviousId] = useState<string | null>(null);
  const subject = popOutSubject(tiles, pinnedId, previousId);
  const shownId = subject.kind === "alone" ? previousId : subject.tile.id;
  if (shownId !== previousId) setPreviousId(shownId);
  // The window has no app CSS: it borrows the call's tokens and fonts before the first paint, and again on a theme change.
  useLayoutEffect(() => styleWindow(view, POP_OUT_TOKENS), [colorScheme, view]);
  const self = tiles.find((tile) => tile.isLocal);
  const tray = useTray(reactions !== undefined);
  const controls = useControls(view);
  const showSelf = subject.kind !== "alone" && self?.isVideoEnabled === true && Boolean(self.videoTrack);
  return (
    <div
      className="chalk-po"
      data-controls={controls.shown || tray.open || undefined}
      data-tray={tray.open || undefined}
      {...controls.wake}
      onKeyDown={(event) => {
        controls.wake.onKeyDown();
        tray.onKeyDown(event);
      }}
      onPointerDown={(event) => {
        controls.wake.onPointerDown();
        tray.onPointerDown(event);
      }}
    >
      <style>{POP_OUT_CSS}</style>
      <Stage subject={subject} avatar={avatar} />
      {showSelf && self ? <SelfView tile={self} /> : null}
      <NameTag subject={subject} microphone={microphone} />
      <div className="chalk-po-scrim" aria-hidden="true" />
      <div className="chalk-po-controls" role="toolbar" aria-label="Call controls">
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
    </div>
  );
}

/** The call tile's bottom-left name tag: the same place, tokens and mute glyph, so the window reads as the same call. */
function NameTag({ subject, microphone }: { readonly subject: PopOutSubject; readonly microphone: PopOutMediaControl }) {
  const tile = subject.tile;
  if (!tile) return null;
  // The local person's own mute follows their microphone at once, as the dock does; everyone else's comes from the room.
  const muted = tile.isLocal ? !microphone.on && !microphone.busy : tile.isMuted === true;
  return (
    <span className="chalk-po-tag" dir="auto">
      <span>{tagLabel(subject.kind, tile)}</span>
      {muted ? <StageIcon name="mute" size={14} aria-label={`${tile.isLocal ? "You are" : `${tile.displayName} is`} muted`} /> : null}
    </span>
  );
}

/** The dock's reactions button: a smile, or the raised hand while this person's hand is up. */
function ReactionsButton({ handRaised, open, onToggle }: { readonly handRaised: boolean; readonly open: boolean; readonly onToggle: () => void }) {
  return (
    <button type="button" className="chalk-po-button" data-reactions-trigger="" data-hand-raised={handRaised || undefined} aria-label={handRaised ? "Reactions, hand raised" : "Reactions"} title="Reactions" aria-expanded={open} onClick={onToggle}>
      <ShellIcon name={handRaised ? "hand" : "smile"} size={20} />
    </button>
  );
}

/** Whether the reaction tray is open. Escape, or a press in the window outside the tray and its button, closes it. */
function useTray(available: boolean) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return {
    open: available && open,
    close,
    toggle: () => setOpen((current) => !current),
    onKeyDown: (event: React.KeyboardEvent) => {
      if (event.key === "Escape") close();
    },
    onPointerDown: (event: React.PointerEvent) => {
      if (!(event.target as Element).closest(".chalk-po-tray, [data-reactions-trigger]")) close();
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
 * The call's quick reactions in one compact row over the controls, sized for the small window. Focus lands on the first
 * emoji; arrow keys move along the row.
 */
function ReactionTray({ view, reactions, onClose }: { readonly view: Window; readonly reactions: PopOutReactions; readonly onClose: () => void }) {
  // Focus lands on the first emoji once, as the tray opens. A stable callback, so a re-render (someone speaks or joins)
  // never pulls focus back from the emoji the keyboard moved to.
  const focusFirst = useCallback((row: HTMLDivElement | null) => row?.querySelector("button")?.focus(), []);
  const move = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const buttons = [...event.currentTarget.querySelectorAll("button")];
    const at = buttons.indexOf(view.document.activeElement as HTMLButtonElement);
    const next = event.key === "ArrowRight" ? at + 1 : event.key === "ArrowLeft" ? at - 1 : event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    buttons[(next + buttons.length) % buttons.length]?.focus();
  };
  return (
    <div ref={focusFirst} className="chalk-po-tray" role="group" aria-label="Reactions" onKeyDown={move}>
      {DEFAULT_QUICK_REACTIONS.map((emoji) => (
        <button
          key={emoji}
          type="button"
          className="chalk-po-emoji"
          aria-label={`React ${emoji}`}
          onClick={() => {
            reactions.onSelect(emoji);
            onClose();
          }}
        >
          {emoji}
        </button>
      ))}
      {reactions.onToggleHand ? (
        <button
          type="button"
          className="chalk-po-emoji"
          data-hand=""
          aria-pressed={reactions.handRaised}
          aria-label={reactions.handRaised ? "Lower hand" : "Raise hand"}
          title={reactions.handRaised ? "Lower hand" : "Raise hand"}
          onClick={() => {
            reactions.onToggleHand?.();
            onClose();
          }}
        >
          <ShellIcon name="hand" size={20} />
        </button>
      ) : null}
    </div>
  );
}

/** The call tile's name: the local person reads "Name (You)", a shared screen names whose it is. */
function tagLabel(kind: PopOutSubject["kind"], tile: Participant): string {
  if (kind === "screen") return `${tile.displayName}’s screen`;
  return tile.isLocal && tile.displayName !== "You" ? `${tile.displayName} (You)` : tile.displayName;
}

function useControls(view: Window) {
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

function Stage({ subject, avatar }: { readonly subject: PopOutSubject; readonly avatar: CallPopOutWindowProps["avatar"] }) {
  const video = useRef<HTMLVideoElement>(null);
  const tile = subject.tile;
  const screen = subject.kind === "screen";
  const track = screen ? tile?.screenShareTrack : tile?.isVideoEnabled ? tile.videoTrack : null;
  // The advertised publication, not the delivered track: a camera turned on after the tab went to the background is only
  // pulled because the window names it here.
  const publicationId = tile?.isLocal ? undefined : screen ? tile?.screenSharePublicationId : tile?.videoPublicationId;
  const [mirroredSetting] = useMirrorSetting();
  const status = useVideoTrack(video, track, true);
  const playing = status === "playing";
  return (
    <div className="chalk-po-stage" data-kind={subject.kind} data-playing={playing || undefined}>
      {tile && !playing ? <Face tile={tile} avatar={avatar} /> : null}
      {subject.kind === "alone" ? (
        <p className="chalk-po-waiting" role="status">
          Waiting for others to join
        </p>
      ) : null}
      {/* Naming the publication keeps its video pulled while the call's tab is hidden behind this window. */}
      <video ref={video} {...{ [FLOATING_PUBLICATION_ATTRIBUTE]: publicationId }} muted autoPlay playsInline data-playing={playing || undefined} data-mirrored={(tile?.isLocal && mirroredSetting) || undefined} aria-label={tile ? `${tile.displayName}${screen ? "’s screen" : ""}` : undefined} />
    </div>
  );
}

function Face({ tile, avatar }: { readonly tile: Participant; readonly avatar: CallPopOutWindowProps["avatar"] }) {
  const name = tile.displayName || tile.id;
  const { initials, facehashColors } = avatar(name);
  return (
    <div className="chalk-po-face" data-speaking={(tile.isSpeaking && !tile.isMuted) || undefined} role="img" aria-label={`Avatar for ${tile.displayName}`}>
      {tile.avatarUrl ? <img src={tile.avatarUrl} alt="" /> : facehashColors ? <Facehash name={name} size="100%" variant="solid" intensity3d="dramatic" interactive={false} enableBlink={false} colors={[...facehashColors]} /> : <span className="chalk-po-face-initials">{initials}</span>}
    </div>
  );
}

function SelfView({ tile }: { readonly tile: Participant }) {
  const video = useRef<HTMLVideoElement>(null);
  const [mirrored] = useMirrorSetting();
  useVideoTrack(video, tile.videoTrack, true);
  return (
    <div className="chalk-po-self">
      <video ref={video} muted autoPlay playsInline data-mirrored={mirrored || undefined} aria-label="Your camera" />
    </div>
  );
}
