import { FLOATING_PUBLICATION_ATTRIBUTE } from "@q9labsai/chalk-client";
import { Facehash } from "@q9labsai/facehash/react";
import { useRef } from "react";
import { useMirrorSetting } from "../../internal/useMirrorSetting";
import type { Participant } from "../participant-grid/ParticipantGrid";
import { useVideoTrack } from "../participant-tile/useVideoTrack";
import { StageIcon } from "../stage/StageIcon";
import type { TileReaction } from "./pop-out-badges";
import type { SeatRect, ShareSpeaker } from "./pop-out-layout";

export interface PopOutAvatar {
  readonly initials: string;
  readonly facehashColors?: readonly string[];
}

/**
 * How a person without a camera or photo is drawn: a generated face in these colours, or their initials when colours are
 * absent. The call passes it in, so this lazily loaded window shares the call's avatar code instead of carrying a copy.
 */
export type AvatarRecipe = (name: string) => PopOutAvatar;

export const place = (rect: SeatRect): React.CSSProperties => ({ left: rect.x, top: rect.y, width: rect.width, height: rect.height });

/** Tiles this short hide their name tag while the dock is up instead of lifting it over the tile above. */
const SHORT_TILE = 120;

interface PersonTileProps {
  readonly tile: Participant;
  readonly avatar: AvatarRecipe;
  /** Absent for a tile that fills the window. */
  readonly rect?: SeatRect;
  /** The tile touches the window's bottom edge, under the dock. */
  readonly bottom?: boolean;
  /** The local person's own mute, which follows their microphone at once, as the dock does. */
  readonly localMuted?: boolean;
  readonly reaction?: TileReaction;
  readonly children?: React.ReactNode;
}

/**
 * A person's seat: their camera, or their face when it is off (the seat stays, so a camera toggle never rearranges the
 * window), the call tile's speaking ring and bottom-left name tag, and a badge for a reaction they just sent.
 */
export function PersonTile({ tile, avatar, rect, bottom = rect === undefined, localMuted, reaction, children }: PersonTileProps): React.JSX.Element {
  const video = useRef<HTMLVideoElement>(null);
  const [mirroredSetting] = useMirrorSetting();
  const playing = useVideoTrack(video, tile.isVideoEnabled ? tile.videoTrack : null, true) === "playing";
  return (
    <div
      className="chalk-po-tile"
      style={rect ? place(rect) : undefined}
      data-fill={rect ? undefined : ""}
      data-bottom={bottom || undefined}
      data-short={(rect && rect.height < SHORT_TILE) || undefined}
      data-playing={playing || undefined}
      data-speaking={(tile.isSpeaking && !tile.isMuted) || undefined}
    >
      {playing ? null : <Face tile={tile} avatar={avatar} />}
      {children}
      {/* Naming the publication keeps its video pulled while the call's tab is hidden behind this window. */}
      <video ref={video} {...{ [FLOATING_PUBLICATION_ATTRIBUTE]: tile.isLocal ? undefined : tile.videoPublicationId }} muted autoPlay playsInline data-playing={playing || undefined} data-mirrored={(tile.isLocal && mirroredSetting) || undefined} aria-label={tile.displayName} />
      {reaction ? <ReactionBadge reaction={reaction} name={tile.displayName} /> : null}
      <NameTag tile={tile} muted={tile.isLocal ? localMuted === true : tile.isMuted === true} />
    </div>
  );
}

function ReactionBadge({ reaction, name }: { readonly reaction: TileReaction; readonly name: string }) {
  return (
    <span key={`${reaction.emoji}${reaction.count}`} className="chalk-po-reaction" role="img" aria-label={`${name} reacted ${reaction.emoji}`}>
      {reaction.emoji}
      {reaction.count > 1 ? <b>×{reaction.count}</b> : null}
    </span>
  );
}

/** The call tile's name tag: the same place, tokens, mute glyph and raised-hand mark, so the window reads as the same call. */
export function NameTag({ tile, muted, label = tagLabel(tile) }: { readonly tile: Participant; readonly muted: boolean; readonly label?: string }): React.JSX.Element {
  return (
    <span className="chalk-po-tag" dir="auto">
      <span>{label}</span>
      <Status tile={tile} muted={muted} />
    </span>
  );
}

function Status({ tile, muted }: { readonly tile: Participant; readonly muted: boolean }) {
  return (
    <>
      {muted ? <StageIcon name="mute" size={14} aria-label={`${tile.isLocal ? "You are" : `${tile.displayName} is`} muted`} /> : null}
      {tile.isHandRaised ? (
        <b className="chalk-po-hand" role="img" aria-label={`Hand raised${tile.handRaiseOrder ? `, number ${tile.handRaiseOrder}` : ""}`}>
          <StageIcon name="hand" size={14} />
          {tile.handRaiseOrder ?? null}
        </b>
      ) : null}
    </>
  );
}

/** The local person reads "Name (You)", as on their call tile. */
export function tagLabel(tile: Participant): string {
  return tile.isLocal && tile.displayName !== "You" ? `${tile.displayName} (You)` : tile.displayName;
}

export function Face({ tile, avatar }: { readonly tile: Participant; readonly avatar: AvatarRecipe }): React.JSX.Element {
  const name = tile.displayName || tile.id;
  const { initials, facehashColors } = avatar(name);
  return (
    <div className="chalk-po-face" role="img" aria-label={`Avatar for ${tile.displayName}`}>
      {tile.avatarUrl ? <img src={tile.avatarUrl} alt="" /> : facehashColors ? <Facehash name={name} size="100%" variant="solid" intensity3d="dramatic" interactive={false} enableBlink={false} colors={[...facehashColors]} /> : <span className="chalk-po-face-initials">{initials}</span>}
    </div>
  );
}

/**
 * Who is speaking beside a shared screen, in the space the screen leaves: a live thumbnail and their name, or just their
 * face and name in a short strip. With no space left it floats over the screen's top corner while the dock is up.
 */
export function SpeakerStrip({ speaker, kind, rect, avatar }: { readonly speaker: Participant; readonly kind: Exclude<ShareSpeaker, "tile">; readonly rect?: SeatRect; readonly avatar: AvatarRecipe }): React.JSX.Element {
  const video = useRef<HTMLVideoElement>(null);
  const thumbnail = kind === "thumbnail";
  const playing = useVideoTrack(video, thumbnail && speaker.isVideoEnabled ? speaker.videoTrack : null, thumbnail) === "playing";
  return (
    <div className="chalk-po-strip" data-kind={kind} style={rect ? place(rect) : undefined} data-speaking={(speaker.isSpeaking && !speaker.isMuted) || undefined}>
      {thumbnail ? (
        <span className="chalk-po-thumb" data-playing={playing || undefined}>
          {playing ? null : <Face tile={speaker} avatar={avatar} />}
          <video ref={video} {...{ [FLOATING_PUBLICATION_ATTRIBUTE]: speaker.videoPublicationId }} muted autoPlay playsInline data-playing={playing || undefined} aria-label={speaker.displayName} />
        </span>
      ) : (
        <Face tile={speaker} avatar={avatar} />
      )}
      <span className="chalk-po-strip-name" dir="auto">
        {speaker.displayName}
      </span>
      <Status tile={speaker} muted={speaker.isMuted === true} />
    </div>
  );
}

export function SelfView({ tile }: { readonly tile: Participant }): React.JSX.Element {
  const video = useRef<HTMLVideoElement>(null);
  const [mirrored] = useMirrorSetting();
  // The window's sheet keeps a video hidden until it plays, so the corner never flashes black.
  const playing = useVideoTrack(video, tile.videoTrack, true) === "playing";
  return (
    <div className="chalk-po-self">
      <video ref={video} muted autoPlay playsInline data-playing={playing || undefined} data-mirrored={mirrored || undefined} aria-label="Your camera" />
    </div>
  );
}

/** "+N" for the people without a seat, and a raised-hand count when any of them has a hand up. */
export function Overflow({ hidden, hands }: { readonly hidden: number; readonly hands: number }): React.JSX.Element | null {
  if (hidden === 0 && hands === 0) return null;
  const people = hidden === 1 ? "1 more person" : `${hidden} more people`;
  const raised = hands === 1 ? "1 raised hand" : `${hands} raised hands`;
  const label = [hidden > 0 ? people : "", hands > 0 ? `${raised}${hidden > 0 ? " among them" : ""}` : ""].filter(Boolean).join(", ");
  return (
    <span className="chalk-po-more" role="img" aria-label={label} title={label}>
      {hands > 0 ? (
        <b className="chalk-po-hand">
          <StageIcon name="hand" size={14} />
          {hands}
        </b>
      ) : null}
      {hidden > 0 ? `+${hidden}` : null}
    </span>
  );
}
