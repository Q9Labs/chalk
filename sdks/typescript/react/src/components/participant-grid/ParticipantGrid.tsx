import React, { useMemo } from "react";
import type { TileAction } from "../participant-tile/TileOptions";
import { useMedia, useParticipants, useSelf } from "../../bindings/hooks";
import { UserGroupIcon } from "../../utils/icons";
import { ChalkBadge, ChalkEmptyState } from "../chalk-ui";
import { useIsMobile } from "@q9labsai/chalk-whiteboard/media-query";
import type { ParticipantDevice } from "@q9labsai/chalk-client";
import { toVideoParticipants } from "../../selectors/space-selectors";
import { Stage } from "../stage/Stage";
import { buildStageItems, type StageItem } from "../stage/stage-items";
import { useStableParticipants } from "../../internal/useStableParticipants";

export type TileFocus = { readonly appState?: "active" | "inactive" | "background"; readonly windowed?: boolean; readonly steppedAway?: "reading" | "notes" | "break"; readonly allowed?: boolean };
export interface Participant {
  id: string;
  displayName: string;
  identityKind?: "user" | "agent" | "guest";
  /** The device's name, with "· 2 devices" when the same person is connected twice. */
  deviceHint?: string;
  /** The device behind the tile badge shown for a phone, tablet or foldable. */
  device?: ParticipantDevice;
  isLocal?: boolean;
  /** A different seat belonging to the local person. */
  isOwnDevice?: boolean;
  /** Voice activity for this participant, from sync presence. */
  isSpeaking?: boolean;
  /** Normalized voice level (0–1); omit when the integration only supplies speaking activity. */
  audioLevel?: number;
  /** The single loudest participant right now, from sync presence. */
  isActiveSpeaker?: boolean;
  isMuted?: boolean;
  /** Camera on. Screen sharing is reported separately via `isScreenSharing`. */
  isVideoEnabled?: boolean;
  /** The SFU stopped this camera because the viewer's link is too slow. It returns on its own. */
  isVideoPausedForNetwork?: boolean;
  isScreenSharing?: boolean;
  isHandRaised?: boolean;
  focus?: TileFocus;
  /** Extra actions in this tile's own menu, such as Focus step-away controls. */
  focusActions?: readonly TileAction[];
  handRaiseOrder?: number;
  screenShareHasAudio?: boolean;
  screenShareAspect?: number;
  screenShareState?: "live" | "connecting" | "paused" | "low-quality";
  /** 0 or absent means unknown and shows nothing; 1 is very poor and 2 is weak, and both show a signal. */
  connectionQuality?: 0 | 1 | 2 | 3 | 4;
  /** The person's seat dropped from the call and Sync is waiting for it to come back. */
  isReconnecting?: boolean;
  avatarUrl?: string;
  videoTrack?: MediaStreamTrack | null;
  screenShareTrack?: MediaStreamTrack | null;
  /** The remote camera publication, so the tile can report whether it is on screen before its video arrives. */
  videoPublicationId?: string;
  /** The remote screen-share publication, reported the same way. */
  screenSharePublicationId?: string;
  screenShareAudioTrack?: MediaStreamTrack | null;
}

export interface ParticipantGridProps {
  layout?: "grid" | "focus";
  /** Mobile variant allows narrower tiles; defaults from the viewport. */
  variant?: "desktop" | "mobile";
  pinnedParticipantId?: string;
  onOverflowClick?: () => void;
  onParticipantClick?: (participantId: string) => void;
  onParticipantDoubleClick?: (participantId: string) => void;
  /** Upper bound of visible tiles; further participants fold into the +N tile. */
  maxVisibleParticipants?: number;
  className?: string;
  /** Keeps the classic screen-share indicator available to callers; Chalk renders it in the stage tile. */
  showScreenShareIndicator?: boolean;
  /** Optional preview or app-owned surface when no real screen-share track is available. */
  screenShareContent?: React.ReactNode;
}

const MIN_TILE_WIDTH = { desktop: 150, mobile: 88 } as const;

/** Stage of participant tiles for the current Space; screen shares appear as their own tiles. */
export function ParticipantGrid(props: ParticipantGridProps): React.JSX.Element {
  const self = useSelf();
  const participantsSlice = useParticipants();
  const media = useMedia();
  const localId = self.participantId ?? "local";
  const current = useMemo(() => {
    const hasLocalPresence = Boolean(self.participantId || self.displayName || Object.values(media.local).some((track) => track.state !== "disabled"));
    return hasLocalPresence ? toVideoParticipants(participantsSlice.roster, media.remote, localId, self.displayName ?? "You", media.local) : [];
  }, [localId, media.local, media.remote, participantsSlice.roster, self.displayName, self.participantId]);
  const participants = useStableParticipants(current);

  return <ParticipantGridSurface {...props} participants={participants} />;
}

interface ParticipantGridSurfaceProps extends ParticipantGridProps {
  readonly participants: readonly Participant[];
}

export const ParticipantGridSurface = React.memo(function ParticipantGridSurface({ participants, layout = "grid", variant, pinnedParticipantId, onOverflowClick, onParticipantClick, onParticipantDoubleClick, maxVisibleParticipants, className, screenShareContent }: ParticipantGridSurfaceProps) {
  const isMobile = useIsMobile();
  const effectiveVariant = variant ?? (isMobile ? "mobile" : "desktop");
  const items = useMemo(() => buildStageItems(participants, false), [participants]);

  return (
    <Stage
      items={items}
      layout={layout}
      pinnedId={pinnedParticipantId}
      onOverflowClick={onOverflowClick}
      onItemClick={onParticipantClick ? (item) => forwardParticipant(item, onParticipantClick) : undefined}
      onItemDoubleClick={onParticipantDoubleClick ? (item) => forwardParticipant(item, onParticipantDoubleClick) : undefined}
      maxPerPage={maxVisibleParticipants}
      minTileWidth={MIN_TILE_WIDTH[effectiveVariant]}
      renderPrimaryContent={screenShareContent ? (item) => (item.kind === "screen-share" ? screenShareContent : undefined) : undefined}
      className={className}
      emptyState={<QuietSpace />}
    />
  );
});

function forwardParticipant(item: StageItem, handler: (participantId: string) => void): void {
  if (item.kind === "whiteboard" || item.kind === "document") return;
  handler(item.participant.id);
}

/** Empty stage message shared by the participant grid and the space views. */
export function QuietSpace(): React.JSX.Element {
  return (
    <ChalkEmptyState className="w-full max-w-sm px-7 py-10 sm:px-10" title="The Space is quiet" description="No other Participants are here yet." aria-live="polite" aria-atomic="true">
      <ChalkBadge aria-hidden="true" tone="neutral" className="mx-auto mb-5 size-12 min-h-0 min-w-0 p-0 text-[var(--chalk-app-text-muted)]">
        <UserGroupIcon size={24} />
      </ChalkBadge>
    </ChalkEmptyState>
  );
}

ParticipantGrid.displayName = "ParticipantGrid";
