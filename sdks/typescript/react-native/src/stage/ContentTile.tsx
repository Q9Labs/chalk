import { canDrawWhiteboard, ChalkWhiteboardViewBounds, type SpaceSnapshot } from "@q9labsai/chalk-client";
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { EmbeddedWhiteboard } from "../components/EmbeddedWhiteboard";
import { RtcVideoView } from "../components/RtcVideoView";
import { useSpaceClient } from "../context/space-client-context";
import { useDeviceLayout } from "../frame/device-layout";
import { LandscapeControlsContext } from "../frame/call-controls";
import { useDevScenario } from "../dev-scenario";
import { useMeasuredRef } from "../frame/measurement";
import { createNativeMediaStream } from "../media/native-webrtc";
import type { Frame } from "../motion/MovingFrame";
import { useToasts } from "../primitives/toast/ToastStack";
import { NameTag } from "../primitives/NameTag";
import { ScreenAnnotationLayer } from "../screen-annotation/ScreenAnnotationLayer";
import { AnnotationVideoView } from "../screen-annotation/AnnotationVideoView";
import { AnnotationDock, useAnnotationPeople } from "../screen-annotation/AnnotationDock";
import { matchLayer, type StageAnnotation } from "../screen-annotation/model";
import { useNativeAnnotationSource } from "../screen-annotation/use-native-annotation-source";
import { PresentedFile } from "../presenting/PresentedFile";
import { useTheme } from "../theme/theme";
import { radii } from "../theme/tokens";
import { closeNativeBoard } from "../whiteboard/board-presentation";
import type { SharedContent } from "./shared-content";
import { useStageView } from "./stage-view";
import { useSpaceSelector } from "./space-selector";

export type ContentTileProps = {
  readonly annotation?: StageAnnotation;
  readonly content: SharedContent;
  /** The content's box inside the tile, letterboxed to its aspect. */
  readonly inner: Frame;
  /** A small tile in the rows; tapping it brings the content back to the spotlight. */
  readonly mini: boolean;
  readonly onShowInSpotlight: () => void;
};

/** The shared screen, board or file as one stage tile (`.tile.content`), kept mounted while it moves. */
export const ContentTile = memo(function ContentTile({ annotation, content, inner, mini, onShowInSpotlight }: ContentTileProps): React.JSX.Element {
  const { colors } = useTheme();
  const tileStyle = [styles.tile, { backgroundColor: colors.tile }];
  const tileRef = useMeasuredRef<View>("tile.content", tileStyle);
  return (
    <View ref={tileRef} style={tileStyle} testID="tile.content">
      {content.kind === "screen" ? (
        <ScreenShare annotation={annotation} inner={inner} mini={mini} onShowInSpotlight={onShowInSpotlight} sharerId={content.sharerId} />
      ) : content.kind === "file" ? (
        <PresentedFile documentId={content.documentId} height={inner.height} mini={mini} onShowInSpotlight={onShowInSpotlight} width={inner.width} />
      ) : (
        <Board mini={mini} onShowInSpotlight={onShowInSpotlight} />
      )}
    </View>
  );
});

function ScreenShare({ annotation, sharerId, inner, mini, onShowInSpotlight }: { readonly annotation?: StageAnnotation; readonly sharerId: string; readonly inner: Frame; readonly mini: boolean; readonly onShowInSpotlight: () => void }): React.JSX.Element {
  const { colors } = useTheme();
  const selectScreen = useMemo(() => (snapshot: SpaceSnapshot) => snapshot.media.remote.find((media) => media.participantId === sharerId && media.source === "screen")?.track ?? null, [sharerId]);
  const selectPublication = useMemo(() => (snapshot: SpaceSnapshot) => snapshot.media.remote.find((media) => media.participantId === sharerId && media.source === "screen")?.publicationId ?? null, [sharerId]);
  const selectPlayable = useMemo(() => (snapshot: SpaceSnapshot) => !snapshot.media.remote.some((media) => media.participantId === sharerId && media.source === "screen" && media.pausedForNetwork), [sharerId]);
  const playable = useSpaceSelector(selectPlayable);
  const track = useSpaceSelector(selectScreen);
  const publicationId = useSpaceSelector(selectPublication);
  const selectName = useMemo(() => (snapshot: SpaceSnapshot) => snapshot.participants.roster.find((person) => person.participantId === sharerId)?.displayName ?? "", [sharerId]);
  const selectAgent = useMemo(() => (snapshot: SpaceSnapshot) => snapshot.participants.roster.find((person) => person.participantId === sharerId)?.identityKind === "agent", [sharerId]);
  const sharerName = useSpaceSelector(selectName);
  const sharerAgent = useSpaceSelector(selectAgent);
  const selfId = useSpaceSelector(selectSelfId);
  const slot = useDevScenario().screenSlots?.[sharerId];
  const streamURL = useMemo(() => (track ? createNativeMediaStream(track).toURL() : null), [track]);
  const name = selfId === sharerId ? "Your screen" : `${sharerName.split(" ")[0]}’s screen`;
  const annotate = playable && !mini && annotation && publicationId && selfId && (!annotation.publicationId || annotation.publicationId === publicationId);

  return (
    <>
      <View style={[styles.box, { left: inner.x, top: inner.y, width: inner.width, height: inner.height, backgroundColor: colors.tile }]} testID="tile.content.screen">
        {slot ?? (streamURL ? annotate && track ? <AnnotationScreenShare annotation={annotation} inner={inner} publicationId={publicationId} selfId={selfId} streamURL={streamURL} track={track} /> : <RtcVideoView objectFit="contain" streamURL={streamURL} style={StyleSheet.absoluteFill} /> : null)}
      </View>
      {mini ? <Pressable accessibilityLabel={`Show ${name} in spotlight`} accessibilityRole="button" onPress={onShowInSpotlight} style={StyleSheet.absoluteFill} testID="tile.content.open" /> : null}
      <View pointerEvents="none" style={StyleSheet.absoluteFill}>
        <NameTag agent={sharerAgent} icon="share" name={name} testID="tile.content.name" />
      </View>
    </>
  );
}

function AnnotationScreenShare({ annotation, inner, publicationId, selfId, streamURL, track }: { readonly annotation: StageAnnotation; readonly inner: Frame; readonly publicationId: string; readonly selfId: string; readonly streamURL: string; readonly track: MediaStreamTrack }): React.JSX.Element {
  const { client, actions, boardSaveEnabled } = annotation;
  const space = useSpaceClient();
  const selectBoardTransport = useCallback(() => space.whiteboard.transport(), [space]);
  const transport = useSpaceSelector(selectBoardTransport);
  const toasts = useToasts();
  const roster = useSpaceSelector(selectRoster);
  const people = useAnnotationPeople(selfId);
  const canSave = useSpaceSelector(selectCanSave);
  const subscribe = useCallback((listener: () => void) => client.subscribe(listener), [client]);
  const getMatch = useCallback(() => matchLayer(client, publicationId) !== null, [client, publicationId]);
  const matched = useSyncExternalStore(subscribe, getMatch, getMatch);
  const source = useNativeAnnotationSource(matched ? streamURL : null);
  const viewport = { x: 0, y: 0, width: inner.width, height: inner.height };
  const ownName = roster.find((person) => person.participantId === selfId)?.displayName ?? "";
  return (
    <ScreenAnnotationLayer
      client={client}
      actions={actions}
      canSave={canSave}
      boardSave={boardSaveEnabled && transport?.files.uploadFile ? { space, transport } : undefined}
      publicationId={publicationId}
      person={{ id: selfId, name: ownName }}
      people={people}
      source={source}
      viewport={viewport}
      video={(rect, onPresented, burnedIn) => {
        const style = [styles.box, { left: rect.x, top: rect.y, width: rect.width, height: rect.height }];
        return burnedIn ? <AnnotationVideoView track={track} streamURL={streamURL} style={style} onPresented={onPresented} /> : <RtcVideoView objectFit="contain" streamURL={streamURL} style={style} />;
      }}
      controls={(tray: ReactNode) => (tray ? <AnnotationDock>{tray}</AnnotationDock> : null)}
      reportError={(message) => toasts.show({ kind: "error", dismissible: true, message })}
    />
  );
}

const selectBoard = (snapshot: SpaceSnapshot) => snapshot.whiteboard.engine.status;
const selectRoster = (snapshot: SpaceSnapshot) => snapshot.participants.roster;
const selectSelfId = (snapshot: SpaceSnapshot) => snapshot.self.participantId;
const selectConnection = (snapshot: SpaceSnapshot) => snapshot.connection.status;
const selectAccess = (snapshot: SpaceSnapshot) => snapshot.whiteboard.access;
const selectCanSave = (snapshot: SpaceSnapshot) => snapshot.whiteboard.access.canDraw;
const selectCanManage = (snapshot: SpaceSnapshot) => snapshot.self.can("manageWhiteboard");
const selectCanDrawBoard = (snapshot: SpaceSnapshot) => canDrawWhiteboard(snapshot.whiteboard, snapshot.self.can("drawWhiteboard"));
const selectSceneId = (snapshot: SpaceSnapshot) => snapshot.whiteboard.engine.sceneId;

/** The shared board uses the same renderer, tools and view protocol as web. */
function Board({ mini, onShowInSpotlight }: { readonly mini: boolean; readonly onShowInSpotlight: () => void }): React.JSX.Element {
  const client = useSpaceClient();
  const { colors, scheme } = useTheme();
  const view = useStageView();
  const { width, height } = useDeviceLayout();
  const landscapeControlsVisible = useContext(LandscapeControlsContext);
  const phone = Math.min(width, height) < 600;
  const status = useSpaceSelector(selectBoard);
  const roster = useSpaceSelector(selectRoster);
  const selfId = useSpaceSelector(selectSelfId);
  const connectionStatus = useSpaceSelector(selectConnection);
  const sceneId = useSpaceSelector(selectSceneId);
  const access = useSpaceSelector(selectAccess);
  const canManage = useSpaceSelector(selectCanManage);
  const canPresent = useSpaceSelector(selectCanDrawBoard);
  const toasts = useToasts();
  const transport = useMemo(() => client.whiteboard.transport(), [client, status]);
  const [capabilities, setCapabilities] = useState({ canDraw: false, canClear: false, viewsAvailable: false });
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [subscription] Mirror whiteboard capabilities from transport summaries; return the summary unsubscribe function.
  useEffect(() => transport?.subscribeSummary?.((summary) => setCapabilities({ canDraw: summary.canDraw, canClear: summary.canClear, viewsAvailable: transport.supportsViews === true })), [transport]);
  const board = useMemo(
    () => ({
      primary: !mini,
      phone,
      landscapeControlsVisible,
      following: view.following,
      ownParticipantId: selfId,
      people: roster.map((person) => ({ id: person.participantId, displayName: person.displayName })),
      viewBounds: ChalkWhiteboardViewBounds,
      sceneId,
      sceneStatus: status,
      connectionStatus,
      viewsAvailable: capabilities.viewsAvailable,
      closeAvailable: canPresent,
      ...(canManage && access.policy !== null && transport?.setDrawPolicy
        ? {
            whoCanDraw: {
              policy: access.policy,
              people: roster
                .filter((person) => person.participantId !== selfId && !person.capabilities.includes("manageWhiteboard"))
                .map((person) => ({ id: person.participantId, name: person.displayName, picked: access.permissions.some((permission) => permission.participantId === person.participantId && permission.canDraw) })),
            },
          }
        : {}),
      colors,
    }),
    [mini, phone, landscapeControlsVisible, view.following, selfId, roster, sceneId, status, connectionStatus, capabilities.viewsAvailable, canPresent, canManage, access, transport, colors],
  );
  const onClose = useCallback(() => {
    if (!transport) return;
    void closeNativeBoard(client, view, transport).catch(() => toasts.show({ kind: "error", dismissible: true, message: "Couldn’t close the board. Try again." }));
  }, [client, transport, toasts, view]);
  const journeyId = useRef(`board-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`).current;

  return (
    <>
      {transport ? (
        <EmbeddedWhiteboard
          board={board}
          canClear={capabilities.canClear}
          canDraw={!mini && capabilities.canDraw}
          journeyId={journeyId}
          onCloseBoard={canPresent ? onClose : undefined}
          onFollow={view.setFollowing}
          style={StyleSheet.absoluteFill}
          testID="tile.content.board"
          theme={scheme}
          transport={transport}
        />
      ) : null}
      {mini ? (
        <>
          <Pressable accessibilityLabel="Show the board in spotlight" accessibilityRole="button" onPress={onShowInSpotlight} style={StyleSheet.absoluteFill} testID="tile.content.open" />
          <NameTag icon="pen" name="Board" testID="tile.content.name" />
        </>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  tile: { flex: 1, overflow: "hidden", borderRadius: radii.tilePhone },
  box: { position: "absolute", overflow: "hidden" },
});
