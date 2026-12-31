import { boardDocument, type SpaceSnapshot } from "@q9labsai/chalk-client";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import { useSpaceClient } from "../context/space-client-context";
import { useToasts } from "../primitives/toast/ToastStack";
import { ownNativeBoardSession } from "../whiteboard/native-board-session";
import { useDevScenario } from "../dev-scenario";
import { useDeviceLayout } from "../frame/device-layout";
import { useMeasuredRef } from "../frame/measurement";
import { MovingFrame, type Frame } from "../motion/MovingFrame";
import { tileLeaving, useTileEntering } from "../motion/presence";
import { ChalkText } from "../primitives/ChalkText";
import { ShareAnnotationControls, useAnnotationPeople } from "../screen-annotation/AnnotationDock";
import type { ShareAnnotationPiPControls } from "../screen-annotation/ShareAnnotationPiP";
import type { StageAnnotation } from "../screen-annotation/model";
import { useTheme } from "../theme/theme";
import { elevations, fontFamilies, radii, fontSizes } from "../theme/tokens";
import { ContentTile } from "./ContentTile";
import { nextStageOrder, stageLayout, type StageItem, type StageOrder } from "./layout";
import { ParticipantTile } from "./ParticipantTile";
import { nextSharedLead, noSharedLead, sharedContent, type SharedContent } from "./shared-content";
import { shallowEqual, useSpaceSelector } from "./space-selector";
import { useStageView } from "./stage-view";
import { TileSheet } from "./TileSheet";
import { useStageVideoTiles } from "./video-tile-visibility";

export type StageProps = {
  readonly annotation?: StageAnnotation;
  readonly shareAnnotationPiP?: ShareAnnotationPiPControls | null;
  /** The stage box in screen points, from `frameRegions`. */
  readonly frame: Frame;
  /** The "+N" tile opens People. */
  readonly onOpenPeople: () => void;
};

type Structure = {
  readonly selfId: string | null;
  /** Everyone present, you first, joined by newlines so the selector compares one string. */
  readonly present: string;
  readonly speaker: string | null;
  readonly sharer: string | null;
  readonly board: boolean;
  /** The file on the Board. */
  readonly file: string | null;
  readonly ownShare: string | null;
};

/** Only what decides where tiles go, so a mute or a hand raise never re-renders the stage. */
function selectStructure(snapshot: SpaceSnapshot): Structure {
  const selfId = snapshot.self.participantId;
  const { roster } = snapshot.participants;
  const others = roster.filter((person) => person.participantId !== selfId).map((person) => person.participantId);
  const hasSelf = roster.some((person) => person.participantId === selfId);
  const localShare = snapshot.media.screenShare;
  const ownShare = Platform.OS === "ios" ? localShare.publicationId : roster.find((person) => person.participantId === selfId)?.media.screenSharePublicationId;
  return {
    selfId,
    present: (hasSelf && selfId !== null ? [selfId, ...others] : others).join("\n"),
    speaker: roster.find((person) => person.presence.activeSpeaker)?.participantId ?? null,
    ownShare: localShare.state === "enabled" ? (ownShare ?? null) : null,
    sharer: roster.find((person) => person.participantId !== selfId && person.media.screenShare === "active")?.participantId ?? null,
    board: snapshot.whiteboard.engine.presenting,
    file: boardDocument(snapshot.presenting.documents)?.documentId ?? null,
  };
}

/**
 * The stage: Spotlight or Grid, smart placement of everyone present, and the shared screen,
 * board or file. Tiles are keyed by participant and moved with `MovingFrame`, so a video view is never
 * remounted by a move, a layout switch or a sheet; only tiles on the stage subscribe to video.
 */
export const Stage = memo(function Stage({ annotation, frame, onOpenPeople, shareAnnotationPiP }: StageProps): React.JSX.Element {
  const client = useSpaceClient();
  const toasts = useToasts();
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [resource] Own the native board scene session for this client; release it through ownNativeBoardSession cleanup.
  useEffect(() => ownNativeBoardSession(client, () => toasts.show({ kind: "error", dismissible: true, message: "Couldn’t open the board. Try again from More." })), [client, toasts]);
  const structure = useSpaceSelector(selectStructure, shallowEqual);
  const selectViewsAvailable = useCallback(() => client.whiteboard.transport()?.supportsViews === true, [client]);
  const viewsAvailable = useSpaceSelector(selectViewsAvailable);
  const view = useStageView();
  const { arrangement } = useDeviceLayout();
  const { shareAspect } = useDevScenario();
  const [sheet, setSheet] = useState<{ readonly id: string | null; readonly open: boolean }>({ id: null, open: false });

  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [transition] Clear a departed follow target in the shared StageView provider after commit, not during a child render.
  useEffect(() => {
    if (view.following && !structure.present.split("\n").includes(view.following)) view.setFollowing(null);
  }, [structure.present, view.following, view.setFollowing]);

  const present = useMemo(() => (structure.present ? structure.present.split("\n") : []), [structure.present]);
  const [order, setOrder] = useState<StageOrder>({ order: [], spot: null });
  const next = nextStageOrder(order, present, structure.selfId, structure.speaker);
  if (next !== order) setOrder(next);

  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [transition] Reset shared board and follow overrides on board lifecycle changes; provider updates must happen after commit.
  useEffect(() => {
    view.setBoardOpen(null);
    view.setFollowing(null);
  }, [structure.board, view.setBoardOpen, view.setFollowing]);

  const boardVisible = view.boardOpen ?? structure.board;
  const [lead, setLead] = useState(noSharedLead);
  const nextLead = nextSharedLead(lead, structure.file, structure.sharer);
  if (nextLead !== lead) setLead(nextLead);
  const content = useMemo(() => sharedContent(nextLead, boardVisible), [boardVisible, nextLead]);
  const pinned = view.pinned !== null && present.includes(view.pinned) ? view.pinned : null;
  const items = useMemo(
    () =>
      stageLayout({
        stage: frame,
        // The iPad uses the phone layout today.
        portrait: arrangement !== "landscape",
        layout: view.layout,
        order: next.order,
        spot: next.spot,
        pinned,
        // A file is laid out as the board it lies on: it fills the tile, whatever the shape of its pages.
        content: content ? (content.kind === "screen" ? { kind: "screen", aspect: shareAspect ?? 16 / 9 } : { kind: "board", aspect: null }) : null,
      }),
    [arrangement, content, frame, next, pinned, shareAspect, view.layout],
  );
  useStageVideoTiles(items, content);

  const boardShown = content?.kind === "board";
  const followTile = useCallback(
    (id: string) => {
      if (!boardShown || !viewsAvailable || id === structure.selfId) {
        setSheet({ id, open: true });
        return;
      }
      view.showContent();
      view.setFollowing(view.following === id ? null : id);
    },
    [boardShown, viewsAvailable, structure.selfId, view],
  );
  const openTile = useCallback((id: string) => setSheet({ id, open: true }), []);
  const closeTile = useCallback(() => setSheet((current) => ({ ...current, open: false })), []);
  // Like the mockup's `.stage`, the stage is a full-screen layer: tiles are placed in screen points
  // inside `frame`, so they can move across regions.
  const stageRef = useMeasuredRef<View>("frame.stage", styles.layer);

  return (
    <View pointerEvents="box-none" ref={stageRef} style={styles.layer} testID="frame.stage">
      {items.map((item) => (
        <StageTile
          annotation={Platform.OS === "android" && structure.ownShare ? undefined : annotation}
          content={content}
          item={item}
          key={itemKey(item)}
          mirror={view.mirror}
          onOpenPeople={onOpenPeople}
          onOpenTile={followTile}
          onTileOptions={openTile}
          following={view.following}
          onShowContent={view.showContent}
          peopleCount={present.length}
          pinned={pinned}
        />
      ))}
      {annotation && (shareAnnotationPiP || (structure.ownShare && structure.selfId)) ? <LiveShareAnnotationControls annotation={annotation} publicationId={structure.ownShare} participantId={structure.selfId} pip={shareAnnotationPiP} /> : null}
      <TileSheet onClose={closeTile} open={sheet.open} participantId={sheet.id} />
    </View>
  );
});

function itemKey(item: StageItem): string {
  return item.kind === "person" ? `person:${item.id}` : item.kind;
}

type StageTileProps = {
  readonly annotation?: StageAnnotation;
  readonly item: StageItem;
  readonly content: SharedContent | null;
  readonly pinned: string | null;
  readonly mirror: boolean;
  readonly peopleCount: number;
  readonly following: string | null;
  readonly onTileOptions: (participantId: string) => void;
  readonly onOpenTile: (participantId: string) => void;
  readonly onOpenPeople: () => void;
  readonly onShowContent: () => void;
};

function StageTile({ annotation, item, content, pinned, mirror, peopleCount, onOpenTile, onOpenPeople, onShowContent, following, onTileOptions }: StageTileProps): React.JSX.Element | null {
  const { scheme } = useTheme();
  const float = item.kind === "person" && item.float;
  const entering = useTileEntering();
  return (
    <MovingFrame frame={item.frame} style={float ? [styles.float, { boxShadow: elevations[scheme].floatTile }] : null}>
      <Animated.View exiting={tileLeaving} onLayout={entering.onLayout} style={[styles.fill, entering.style]}>
        {item.kind === "person" ? (
          <ParticipantTile float={float} height={item.frame.height} id={item.id} mirror={mirror} onOpen={onOpenTile} onOptions={onTileOptions} following={following === item.id} pinned={pinned === item.id} width={item.frame.width} />
        ) : item.kind === "content" && content ? (
          <ContentTile annotation={annotation} content={content} inner={item.inner} mini={item.mini} onShowInSpotlight={onShowContent} />
        ) : item.kind === "more" ? (
          <MoreTile count={item.count} onPress={onOpenPeople} peopleCount={peopleCount} />
        ) : null}
      </Animated.View>
    </MovingFrame>
  );
}

/** `.more`: the last tile when the rest don't fit, showing how many more people there are. */
const MoreTile = memo(function MoreTile({ count, peopleCount, onPress }: { readonly count: number; readonly peopleCount: number; readonly onPress: () => void }): React.JSX.Element {
  const { colors } = useTheme();
  const restStyle = [styles.more, { backgroundColor: colors.raised }];
  const moreRef = useMeasuredRef<View>("tile.more", restStyle);
  return (
    <Pressable accessibilityLabel={`Show all ${peopleCount} people`} accessibilityRole="button" onPress={onPress} ref={moreRef} style={({ pressed }) => (pressed ? [styles.more, { backgroundColor: colors.hover }] : restStyle)} testID="tile.more">
      <ChalkText style={styles.moreText}>{`+${count}`}</ChalkText>
    </Pressable>
  );
});

const styles = StyleSheet.create({
  fill: { flex: 1 },
  layer: StyleSheet.absoluteFillObject,
  float: { zIndex: 12, borderRadius: radii.tilePhone },
  more: { flex: 1, borderRadius: radii.tilePhone, alignItems: "center", justifyContent: "center" },
  moreText: { fontFamily: fontFamilies[600], fontSize: fontSizes.title, lineHeight: 22 * 1.4 },
});

function LiveShareAnnotationControls(props: Omit<React.ComponentProps<typeof ShareAnnotationControls>, "people">): React.JSX.Element | null {
  const people = useAnnotationPeople(props.participantId);
  return <ShareAnnotationControls {...props} people={people} />;
}
