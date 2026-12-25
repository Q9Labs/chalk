import { Facehash } from "@q9labsai/facehash/react";
import React, { useMemo, useRef, useState } from "react";

import { usePrefersReducedMotion, useMediaQuery } from "@q9labsai/chalk-whiteboard/media-query";
import { useMirrorSetting } from "../../internal/useMirrorSetting";
import { cn } from "../../utils/cn";
import { getParticipantColor, getParticipantAvatarRecipe, type ParticipantGradientPreference } from "../../utils/colorGenerator";
import { StageIcon } from "../stage/StageIcon";
import { AIBadge } from "../atomic/AIBadge";
import { Avatar } from "../atomic/Avatar";
import { TileOptionsSlot, tileActions } from "./TileOptions";
import { TileShell } from "./TileShell";
import { useVideoTileVisibility } from "./useVideoTileVisibility";
import { useVideoTrack } from "./useVideoTrack";
import { useFramesFrozen, useFrozenFrame } from "./useFrozenFrame";
import { TileReconnecting, TileSignal } from "./TileConnection";
import { TileDevice, badgeDevice } from "./TileDevice";
import { FocusChip } from "../focus/FocusChip";
import type { ParticipantDevice } from "@q9labsai/chalk-client";
import { RECONNECT_NOTICE_MS } from "../connection-status/use-connection-phase";
import { useTrueFor } from "../../internal/useTrueFor";

export interface ParticipantTileProps {
  participant: {
    id: string;
    displayName: string;
    identityKind?: "user" | "agent" | "guest";
    /** The device's name, with "· 2 devices" when the same person is connected twice. */
    deviceHint?: string;
    /** Shows a badge in the bottom-right corner for a phone, tablet or foldable. */
    device?: ParticipantDevice;
    isLocal?: boolean;
    isSpeaking?: boolean;
    /** Normalized voice level (0–1). Activity-only integrations use a neutral speaking level. */
    audioLevel?: number;
    isMuted?: boolean;
    isVideoEnabled?: boolean;
    /** Shows a badge while the SFU holds this camera back for the viewer's network. */
    isVideoPausedForNetwork?: boolean;
    /** This guest dropped out of the call and is trying to come back. */
    isReconnecting?: boolean;
    isScreenSharing?: boolean;
    isHandRaised?: boolean;
    focus?: import("../participant-grid/ParticipantGrid").TileFocus;
    focusActions?: readonly import("./TileOptions").TileAction[];
    /** 0 means unknown; 1–2 show a poor-connection badge. */
    connectionQuality?: 0 | 1 | 2 | 3 | 4;
    avatarUrl?: string;
    /** A remote camera's publication; the tile reports whether it is on screen so hidden video is not pulled. */
    videoPublicationId?: string;
  };
  videoTrack?: MediaStreamTrack | null;
  /** This person's place in the queue when more than one hand is up. */
  handRaiseOrder?: number;
  /** Mirror the video horizontally. Defaults to the persisted self-view preference for local cameras, false for remote cameras. */
  mirror?: boolean;
  showName?: boolean;
  showStatus?: boolean;
  aspectRatio?: "16:9" | "4:3" | "1:1" | "fill";
  onClick?: () => void;
  onDoubleClick?: () => void;
  pinned?: boolean;
  onFollow?: () => void;
  following?: boolean;
  primary?: boolean;
  className?: string;
  style?: React.CSSProperties;
  children?: React.ReactNode;
  showAvatar?: boolean;
  /** Show a generated Facehash when the Participant has no uploaded avatar. */
  generatedAvatars?: boolean;
  gradientPreference?: ParticipantGradientPreference;
  /** Keeps the tile mounted but out of the accessibility tree and tab order (off-page on the stage). */
  hidden?: boolean;
}

export interface ParticipantTileSurfaceProps extends Omit<ParticipantTileProps, "videoTrack"> {
  readonly media?: React.ReactNode;
  readonly mediaVisible: boolean;
  /** The last picture before the call dropped, drawn on a canvas; it takes the avatar's place while the call reconnects. */
  readonly frozenFrame?: { readonly node: React.ReactNode; readonly shown: boolean };
  readonly animatedAvatars?: boolean;
}

const aspectRatioClasses = {
  "16:9": "aspect-video",
  "4:3": "aspect-[4/3]",
  "1:1": "aspect-square",
  fill: "",
};

export const ParticipantTile = React.memo(function ParticipantTile({ videoTrack, ...props }: ParticipantTileProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const status = useVideoTrack(videoRef, videoTrack, props.participant.isVideoEnabled === true);
  useVideoTileVisibility(videoRef, props.participant.isLocal ? undefined : props.participant.videoPublicationId, props.hidden !== true);

  const frozenFrame = useFrozenFrame(videoRef, useFramesFrozen());

  return <ParticipantTileSurface {...props} media={<video ref={videoRef} autoPlay playsInline muted className="h-full w-full object-cover" />} mediaVisible={status === "playing"} frozenFrame={frozenFrame} />;
});

export const ParticipantTileSurface = React.memo(function ParticipantTileSurface({
  participant,
  handRaiseOrder,
  mirror,
  showName = true,
  showStatus = true,
  showAvatar = true,
  generatedAvatars = true,
  aspectRatio = "16:9",
  onClick,
  onDoubleClick,
  pinned,
  onFollow,
  following = false,
  primary,
  className,
  style,
  children,
  gradientPreference,
  hidden,
  media,
  mediaVisible,
  frozenFrame,
  animatedAvatars = true,
}: ParticipantTileSurfaceProps) {
  const prefersReducedMotion = usePrefersReducedMotion();
  const phone = useMediaQuery("(max-width:640px)");
  const [localMirrored] = useMirrorSetting();
  const [deviceLabel, ...deviceDetails] = participant.deviceHint?.split(" · ") ?? [];
  // The badge already names a phone, tablet or foldable, so the name tag then keeps only the device count.
  const deviceBadge = badgeDevice(participant, showStatus);
  const badged = deviceBadge !== undefined;
  const mirrored = mirror ?? (participant.isLocal === true && localMirrored);
  const colors = useMemo(() => getParticipantColor(participant.displayName || participant.id, gradientPreference), [gradientPreference, participant.displayName, participant.id]);
  const recipe = useMemo(() => getParticipantAvatarRecipe(participant.displayName || participant.id, gradientPreference), [participant.displayName, participant.id, gradientPreference]);
  const actionLabel = `${pinned ? "Unpin" : "Pin"} ${participant.displayName}`;
  const followLabel = following ? "Stop following" : "Follow";
  const signalLevel = participant.connectionQuality === 1 || participant.connectionQuality === 2 ? participant.connectionQuality : null;
  const reconnecting = useTrueFor(participant.isReconnecting === true, RECONNECT_NOTICE_MS);
  const actions = tileActions({ label: actionLabel, run: onClick }, { label: followLabel, run: onFollow }, participant.focusActions);
  // On a phone a tap on the tile opens its options, so no tile carries its own "..." button.
  const tapForOptions = phone && actions.length > 0;
  const [optionsOpen, setOptionsOpen] = useState(false);

  return (
    <TileShell
      label={`Video tile for ${participant.displayName}`}
      participantId={participant.id}
      accentColor={colors.primary}
      pinned={pinned}
      ring={following}
      lift={!primary}
      speaking={mediaVisible && participant.isSpeaking && !participant.isMuted}
      audioLevel={participant.audioLevel}
      onClick={tapForOptions ? () => setOptionsOpen(true) : onClick}
      onDoubleClick={onDoubleClick}
      className={cn(aspectRatioClasses[aspectRatio], className)}
      style={style}
      dataTour={participant.isLocal ? "local-video" : "video-grid"}
      hidden={hidden}
      corner={
        <>
          {deviceBadge ? <TileDevice device={deviceBadge} /> : null}
          <FocusChip focus={participant.focus} visible={showStatus} />
          {showStatus && signalLevel ? <TileSignal name={participant.displayName} level={signalLevel} /> : null}
          {showStatus && participant.isVideoEnabled && participant.isVideoPausedForNetwork ? (
            <span role="status" data-part="tile-video-paused" className="pointer-events-none absolute bottom-10 left-1/2 z-30 -translate-x-1/2 whitespace-nowrap rounded-(--corner-md) bg-[var(--chalk-overlay)] px-2 py-1 text-xs text-[var(--chalk-on-overlay)]">
              Video paused for network
            </span>
          ) : null}
          <TileOptionsSlot name={participant.displayName} actions={actions} tapForOptions={tapForOptions} open={optionsOpen} onOpenChange={setOptionsOpen} />
        </>
      }
      chip={
        showName || showStatus ? (
          <>
            {pinned && <StageIcon name="pin" size={14} aria-label="Pinned" />}
            <span data-part="tile-label" className="inline-flex h-[1lh] min-w-0 max-w-full flex-wrap content-start items-center gap-x-(--space-1-5) overflow-hidden">
              {showName && (
                <span className="inline-flex h-full min-w-0 max-w-full items-center gap-x-(--space-1-5)">
                  <span dir="auto" data-part="tile-full-name" className="inline-flex h-full min-w-0 max-w-full items-center [unicode-bidi:plaintext]" title={participant.displayName}>
                    <span className="min-w-0 truncate">{participant.displayName}</span>
                    {participant.isLocal && participant.displayName !== "You" && (
                      <span data-part="tile-self-label" className="shrink-0 whitespace-pre text-[var(--chalk-on-overlay)]">
                        {" "}
                        (You)
                      </span>
                    )}
                  </span>
                  <span dir="auto" data-part="tile-short-name" className="hidden h-full min-w-0 max-w-full shrink-0 truncate [unicode-bidi:plaintext]">
                    {participant.isLocal ? "You" : participant.displayName.split(" ")[0]}
                  </span>
                  {participant.identityKind === "agent" ? <AIBadge /> : null}
                </span>
              )}
              {deviceDetails.length > 0 ? (
                <span data-part="tile-device" className="contents text-(length:--type-caption)">
                  {badged ? null : (
                    <span data-part="tile-device-type" className="flex h-full shrink-0 items-center whitespace-nowrap opacity-80">
                      {deviceLabel}
                    </span>
                  )}
                  <span data-part="tile-device-count" className="flex h-full shrink-0 items-center whitespace-nowrap opacity-80">{`· ${deviceDetails.join(" · ")}`}</span>
                </span>
              ) : null}
            </span>
            {following ? (
              <span data-part="tile-following" className="shrink-0 font-semibold opacity-80">
                following
              </span>
            ) : null}
            {showStatus && participant.isMuted && <StageIcon name="mute" size={14} className="shrink-0 text-[var(--chalk-overlay-danger)]" aria-label="Muted" />}
            {showStatus && participant.isHandRaised && (
              <span className="flex shrink-0 items-center text-[var(--chalk-overlay-warning)]" role="img" aria-label={`Hand raised${handRaiseOrder ? `, number ${handRaiseOrder}` : ""}`}>
                <StageIcon name="hand" size={14} />
                {handRaiseOrder ? <b className="ml-px text-(length:--type-caption) font-bold">{handRaiseOrder}</b> : null}
              </span>
            )}
          </>
        ) : null
      }
    >
      <div className={cn("absolute inset-0 overflow-hidden motion-safe:transition-opacity motion-safe:duration-200 [&>*]:h-full [&>*]:w-full [&>*]:object-cover", mirrored && "scale-x-[-1]", mediaVisible ? "opacity-100" : "opacity-0")}>{media}</div>
      {frozenFrame ? (
        <div aria-hidden="true" className={cn("absolute inset-0 overflow-hidden [&>*]:h-full [&>*]:w-full [&>*]:object-cover", mirrored && "scale-x-[-1]", !frozenFrame.shown && "hidden")}>
          {frozenFrame.node}
        </div>
      ) : null}
      {!mediaVisible && showAvatar && !frozenFrame?.shown && (
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 grid place-items-center">
          <div aria-hidden="true" className="overflow-hidden rounded-full" style={{ width: "clamp(32px,42cqmin,150px)", height: "clamp(32px,42cqmin,150px)" }}>
            {generatedAvatars && !participant.avatarUrl ? (
              <Facehash
                role="img"
                aria-label={`Avatar for ${participant.displayName}`}
                className={cn(
                  !phone &&
                    !prefersReducedMotion &&
                    animatedAvatars &&
                    "group-hover/tile:[&_svg>g]:!transform-none [&_svg>g]:transition-[translate] [&_svg>g]:duration-[90ms] [&_svg>g]:ease-linear [&_text]:origin-bottom [&_text]:[transform-box:fill-box] [&_text]:transition-[scale] [&_text]:duration-[90ms] [&_text]:ease-linear",
                  !phone && !prefersReducedMotion && participant.isSpeaking && !participant.isMuted && "[&_svg>g]:translate-y-[calc(var(--chalk-voice-level)*-5px)] [&_text]:scale-y-[calc(1_+_var(--chalk-voice-level)*.55)]",
                )}
                name={participant.displayName || participant.id}
                size="100%"
                variant="solid"
                intensity3d="dramatic"
                interactive={!phone && !prefersReducedMotion && animatedAvatars}
                enableBlink={!phone && !prefersReducedMotion && animatedAvatars}
                colors={recipe.facehashColors}
              />
            ) : (
              <Avatar name={participant.displayName} src={participant.avatarUrl} size="xl" generated={false} style={{ width: "100%", height: "100%" }} />
            )}
          </div>
        </div>
      )}
      {reconnecting ? <TileReconnecting name={participant.displayName} /> : null}
      {children}
    </TileShell>
  );
});

ParticipantTile.displayName = "ParticipantTile";
ParticipantTileSurface.displayName = "ParticipantTileSurface";

/** The weak-connection cue shares the mockup's three compact signal bars. */
export function SignalBars(): React.JSX.Element {
  return (
    <span aria-hidden="true" className="inline-flex h-3 items-end gap-0.5">
      {[6, 9, 12, 15].map((height, index) => (
        <i key={height} className="block w-[3px] rounded-(--corner-xs)" style={{ height, background: index === 0 ? "var(--chalk-overlay-warning)" : "color-mix(in srgb, var(--chalk-on-overlay) 30%, transparent)" }} />
      ))}
    </span>
  );
}
