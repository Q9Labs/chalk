import PictureInPictureExitIcon from "@hugeicons/core-free-icons/PictureInPictureExitIcon";
import { HugeiconsIcon } from "@hugeicons/react";
import { FLOATING_PUBLICATION_ATTRIBUTE } from "@q9labsai/chalk-client";
import { Facehash } from "@q9labsai/facehash/react";
import { useLayoutEffect, useRef, useState } from "react";
import { useMirrorSetting } from "../../internal/useMirrorSetting";
import { MediaGlyph, ShellIcon } from "../control-bar/ShellIcon";
import type { Participant } from "../participant-grid/ParticipantGrid";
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
  /** Absent while the device cannot be switched, such as before the call is live. */
  readonly onToggle?: () => void;
}

export interface CallPopOutWindowProps {
  /** The floating window the content draws in; its pointer and key events drive the controls. */
  readonly view: Window;
  /** The call's theme; a change re-reads its tokens into the window. */
  readonly colorScheme: "dark" | "light";
  readonly tiles: readonly Participant[];
  readonly pinnedId: string | null;
  readonly isRecording: boolean;
  readonly microphone: PopOutMediaControl;
  readonly camera: PopOutMediaControl;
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

export function CallPopOutWindow({ view, colorScheme, tiles, pinnedId, isRecording, microphone, camera, avatar, onBack, onLeave }: CallPopOutWindowProps): React.JSX.Element {
  // Who was shown last, so a quiet room keeps them instead of jumping.
  const [previousId, setPreviousId] = useState<string | null>(null);
  const subject = popOutSubject(tiles, pinnedId, previousId);
  const shownId = subject.kind === "alone" ? previousId : subject.tile.id;
  if (shownId !== previousId) setPreviousId(shownId);
  // The window has no app CSS: it borrows the call's tokens and fonts before the first paint, and again on a theme change.
  useLayoutEffect(() => styleWindow(view, POP_OUT_TOKENS), [colorScheme, view]);
  const self = tiles.find((tile) => tile.isLocal);
  const controls = useControls(view);
  const showSelf = subject.kind !== "alone" && self?.isVideoEnabled === true && Boolean(self.videoTrack);
  return (
    <div className="chalk-po" data-controls={controls.shown || undefined} {...controls.wake}>
      <style>{POP_OUT_CSS}</style>
      <Stage subject={subject} avatar={avatar} />
      <span className="chalk-po-chip chalk-po-name" dir="auto">
        <span>{subjectLabel(subject)}</span>
        {subject.kind === "person" && subject.tile.isMuted ? <MicOff label={`${subject.tile.displayName} is muted`} /> : null}
      </span>
      {isRecording ? (
        <span className="chalk-po-chip chalk-po-rec">
          <i aria-hidden="true" />
          Rec
        </span>
      ) : null}
      {showSelf && self ? <SelfView tile={self} /> : null}
      {microphone.on ? null : (
        <span className="chalk-po-muted" role="status">
          <MicOff />
          You’re muted
        </span>
      )}
      <div className="chalk-po-scrim" aria-hidden="true" />
      <div className="chalk-po-controls" role="toolbar" aria-label="Call controls">
        <button
          type="button"
          className="chalk-po-button"
          data-off={microphone.on ? undefined : ""}
          aria-pressed={!microphone.on}
          aria-label={microphone.on ? "Mute microphone" : "Unmute microphone"}
          title={microphone.on ? "Mute" : "Unmute"}
          disabled={!microphone.onToggle}
          onClick={microphone.onToggle}
        >
          <MediaGlyph kind="mic" slashed={!microphone.on} busy={false} size={20} />
        </button>
        <button type="button" className="chalk-po-button" data-off={camera.on ? undefined : ""} aria-pressed={!camera.on} aria-label={camera.on ? "Turn off camera" : "Turn on camera"} title={camera.on ? "Turn off camera" : "Turn on camera"} disabled={!camera.onToggle} onClick={camera.onToggle}>
          <MediaGlyph kind="cam" slashed={!camera.on} busy={false} size={20} />
        </button>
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

function subjectLabel(subject: PopOutSubject): string {
  if (subject.kind === "screen") return `${subject.tile.displayName}’s screen`;
  if (subject.kind === "person") return subject.tile.displayName;
  return "Waiting for others to join";
}

/**
 * The controls show while the pointer moves in the window or focus is inside it, and hide after a short rest. The rest is
 * timed by the floating window, which stays visible while the call's own tab is hidden and has its timers slowed.
 */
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
    <div className="chalk-po-stage" data-kind={subject.kind}>
      {tile && !playing ? <Face tile={tile} avatar={avatar} /> : null}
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

function MicOff({ label }: { readonly label?: string }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <path d="M3 3l18 18" />
      <path d="M9 9v2a3 3 0 0 0 5.1 2.1M15 9.3V6a3 3 0 0 0-5.9-.8M5 11a7 7 0 0 0 11.2 5.6M19 11a7 7 0 0 1-.6 2.8M12 18v3" />
    </svg>
  );
}
