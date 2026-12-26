import { FLOATING_PUBLICATION_ATTRIBUTE, type ActiveReaction } from "@q9labsai/chalk-client";
import { useLayoutEffect, useRef, useState } from "react";
import type { Participant } from "../participant-grid/ParticipantGrid";
import { useVideoTrack } from "../participant-tile/useVideoTrack";
import { tileReactions, type TileReaction } from "./pop-out-badges";
import { shareLayout, type SeatRect } from "./pop-out-layout";
import { popOutScene, type PopOutScene, type PopOutShare } from "./pop-out-scene";
import { POP_OUT_CSS, POP_OUT_TOKENS } from "./pop-out-styles";
import { PopOutControls, useControls, useTray, type PopOutMediaControl, type PopOutReactions } from "./PopOutControls";
import { Overflow, PersonTile, place, SelfView, SpeakerStrip, type AvatarRecipe } from "./PopOutTiles";
import { styleWindow } from "./style-window";
import { useGallery, useSeatCap, useWake, useWindowSize, type WindowSize } from "./use-pop-out-stage";
import { formatDuration } from "../space-header/space-header-contract";
import { timeLimitAnnouncement } from "../time-limit/TimeLimitCard";

export type { PopOutMediaControl, PopOutReactions } from "./PopOutControls";
export type { PopOutAvatar } from "./PopOutTiles";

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
  /** The call's live reactions; each shows on its sender's tile for a moment. */
  readonly activeReactions?: readonly ActiveReaction[];
  readonly avatar: AvatarRecipe;
  readonly onBack: () => void;
  readonly onLeave?: () => void;
  /** The last minutes before the call's time limit, and the host's button to add time, if any. */
  readonly timeLimit?: PopOutTimeLimit;
}

export interface PopOutTimeLimit {
  readonly seconds: number;
  readonly action?: { readonly label: string; readonly onClick: () => void };
}

const DEFAULT_SHARE_ASPECT = 16 / 9;

/**
 * The call, small: everyone else in seats that keep their places, a remote shared screen with the speaker beside it, and
 * the call dock's own controls over the bottom while the pointer or keyboard is in the window.
 */
export function CallPopOutWindow({ view, colorScheme, tiles, pinnedId, microphone, camera, reactions, activeReactions = [], avatar, onBack, onLeave, timeLimit }: CallPopOutWindowProps): React.JSX.Element {
  // The window has no app CSS: it borrows the call's tokens and fonts before the first paint, and again on a theme change.
  useLayoutEffect(() => styleWindow(view, POP_OUT_TOKENS), [colorScheme, view]);
  // The remote person who spoke last stays beside a shared screen when the room goes quiet.
  const [lastSpeakerId, setLastSpeakerId] = useState<string | null>(null);
  const speakingNow = tiles.find((tile) => tile.isActiveSpeaker && !tile.isLocal && !tile.isOwnDevice)?.id ?? lastSpeakerId;
  if (speakingNow !== lastSpeakerId) setLastSpeakerId(speakingNow);
  const scene = popOutScene(tiles, pinnedId, speakingNow);
  const { size, measure } = useWindowSize(view);
  const gallery = useGallery(view, scene.kind === "gallery" ? scene.people : [], size, useSeatCap());
  const badges = tileReactions(activeReactions, Date.now());
  useWake(view, badges.wakeInMs);
  const share = useShare(scene.kind === "gallery" ? scene.share : undefined);
  const tray = useTray(view, reactions !== undefined);
  const controls = useControls(view);
  return (
    <div
      ref={measure}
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
      {share.element(size)}
      <Scene scene={scene} self={tiles.find((tile) => tile.isLocal)} gallery={gallery} shareReady={share.ready} aspect={share.aspect} size={size} avatar={avatar} localMuted={!microphone.on && !microphone.busy} badges={badges.badges} />
      <div className="chalk-po-scrim" aria-hidden="true" />
      {timeLimit ? <TimeLeft {...timeLimit} /> : null}
      <PopOutControls view={view} microphone={microphone} camera={camera} reactions={reactions} tray={tray} onBack={onBack} onLeave={onLeave} />
    </div>
  );
}

/** The call's time limit over the top of the window, so a host presenting from another tab still sees it and can add time. */
function TimeLeft({ seconds, action }: PopOutTimeLimit) {
  return (
    <div className="chalk-po-limit" data-urgent={seconds <= 60 || undefined}>
      {/* The count ticks every second, so only this line is announced: once at five minutes and once in the last minute. */}
      <span className="chalk-po-sr" role="status">
        {timeLimitAnnouncement(seconds)}
      </span>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
        <circle cx="12" cy="13" r="8" />
        <path d="M12 9v4l2.5 2.5M9.5 2.5h5" />
      </svg>
      <time>{formatDuration(seconds)} left</time>
      {action ? (
        <button type="button" className="chalk-po-limit-action" onClick={action.onClick}>
          {action.label}
        </button>
      ) : null}
    </div>
  );
}

interface SceneProps {
  readonly scene: PopOutScene;
  readonly self: Participant | undefined;
  readonly gallery: ReturnType<typeof useGallery>;
  /** A remote screen has a frame to show, so it replaces the gallery. */
  readonly shareReady: boolean;
  readonly aspect: number;
  readonly size: WindowSize;
  readonly avatar: AvatarRecipe;
  readonly localMuted: boolean;
  readonly badges: ReadonlyMap<string, TileReaction>;
}

/** Everything under the dock: the people in their seats, or a shared screen with its speaker, the self view and "+N". */
function Scene({ scene, self, gallery, shareReady, aspect, size, avatar, localMuted, badges }: SceneProps) {
  const tile = (person: Participant, rect?: SeatRect, bottom?: boolean, children?: React.ReactNode) => (
    <PersonTile key={person.id} tile={person} avatar={avatar} rect={rect} bottom={bottom} localMuted={localMuted} reaction={badges.get(person.id)}>
      {children}
    </PersonTile>
  );
  if (scene.kind === "alone")
    return self
      ? tile(
          self,
          undefined,
          true,
          <p className="chalk-po-waiting" role="status">
            Waiting for others to join
          </p>,
        )
      : null;
  // The local person's own camera sits in the corner only while one other person fills the window.
  const oneOther = scene.kind === "pinned" || (!shareReady && gallery.seated.length === 1 && gallery.hidden.length === 0);
  const selfView = oneOther && self?.isVideoEnabled === true && self.videoTrack ? <SelfView tile={self} /> : null;
  if (scene.kind === "pinned") return <>{[tile(scene.tile), selfView]}</>;
  const share = shareReady ? scene.share : undefined;
  // During a share only the speaker is drawn, so every other raised hand counts as hidden.
  const unseen = share ? scene.people.filter((person) => person.id !== share.speaker.id) : gallery.hidden;
  const single = gallery.rects.length === 1;
  return (
    <>
      {share ? <ShareSpeakerView share={share} size={size} aspect={aspect} render={tile} avatar={avatar} /> : gallery.seated.map((person, index) => (single ? tile(person) : tile(person, gallery.rects[index], isBottom(gallery.rects[index], size))))}
      {selfView}
      <Overflow hidden={share ? 0 : gallery.hidden.length} hands={unseen.filter((person) => person.isHandRaised).length} />
    </>
  );
}

const isBottom = (rect: SeatRect | undefined, size: WindowSize) => rect !== undefined && rect.y + rect.height >= size.height - 1;

/**
 * A remote shared screen. Its video is mounted as soon as someone shares, named so the window pulls it even while the call's
 * tab is hidden, but the gallery stays until the screen has a frame to show, so the window never goes blank.
 */
function useShare(share: PopOutShare | undefined) {
  const video = useRef<HTMLVideoElement>(null);
  const [aspect, setAspect] = useState(DEFAULT_SHARE_ASPECT);
  const ready = useVideoTrack(video, share?.presenter.screenShareTrack, share !== undefined) === "playing" && share !== undefined;
  const measure = (event: React.SyntheticEvent<HTMLVideoElement>) => {
    const { videoWidth, videoHeight } = event.currentTarget;
    if (videoWidth > 0 && videoHeight > 0) setAspect(videoWidth / videoHeight);
  };
  const element = (size: WindowSize) =>
    share ? (
      <video
        ref={video}
        className="chalk-po-screen"
        {...{ [FLOATING_PUBLICATION_ATTRIBUTE]: share.presenter.screenSharePublicationId }}
        style={ready ? place(shareLayout(size.width, size.height, aspect).screen) : undefined}
        data-ready={ready || undefined}
        muted
        autoPlay
        playsInline
        aria-label={`${share.presenter.displayName}’s screen`}
        onLoadedMetadata={measure}
        onResize={measure}
      />
    ) : null;
  return { ready, aspect, element };
}

interface ShareSpeakerViewProps {
  readonly share: PopOutShare;
  readonly size: WindowSize;
  readonly aspect: number;
  readonly avatar: AvatarRecipe;
  readonly render: (person: Participant, rect?: SeatRect, bottom?: boolean) => React.JSX.Element;
}

/** The speaker beside a shared screen, never over it: a tile underneath in a tall window, else a thumbnail or name strip. */
function ShareSpeakerView({ share, size, aspect, avatar, render }: ShareSpeakerViewProps) {
  const layout = shareLayout(size.width, size.height, aspect);
  if (layout.speaker === "tile") return render(share.speaker, layout.strip, true);
  return <SpeakerStrip speaker={share.speaker} kind={layout.speaker} rect={layout.strip} avatar={avatar} />;
}
