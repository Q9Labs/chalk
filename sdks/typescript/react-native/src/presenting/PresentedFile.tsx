import type { PresentingDocument, PresentingDocumentManifest, PresentingDocumentPage, SpaceSnapshot } from "@q9labsai/chalk-client";
import { useCallback, useMemo, useRef } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import type { Frame } from "../motion/MovingFrame";
import { ChalkText } from "../primitives/ChalkText";
import { NameTag } from "../primitives/NameTag";
import { useSpaceSelector } from "../stage/space-selector";
import { useTheme } from "../theme/theme";
import { space } from "../theme/tokens";
import { PageControls, useControlInsets } from "./PageControls";
import { movePage, pageFrame, pagePart, toggleZoom, type PageBox, type PageMove } from "./page-geometry";
import { PageImage } from "./PageImage";
import { PageInk } from "./PageInk";
import { useGlide } from "./use-glide";
import { usePagePlace, type PagePlace } from "./use-page-place";

export type PresentedFileProps = {
  readonly documentId: string;
  readonly width: number;
  readonly height: number;
  /** A small tile in the rows; tapping it brings the file back to the spotlight. */
  readonly mini: boolean;
  readonly onShowInSpotlight: () => void;
};

const selectSelfId = (snapshot: SpaceSnapshot) => snapshot.self.participantId;

/** A file on the Board: everyone sees the presenter's page, zoom and place on it, and what people wrote there. */
export function PresentedFile({ documentId, ...tile }: PresentedFileProps): React.JSX.Element | null {
  const selectDocument = useCallback((snapshot: SpaceSnapshot) => snapshot.presenting.documents.find((document) => document.documentId === documentId) ?? null, [documentId]);
  const document = useSpaceSelector(selectDocument);
  return document ? <FileTile key={documentId} {...tile} document={document} /> : null;
}

function FileTile({ document, width, height, mini, onShowInSpotlight }: Omit<PresentedFileProps, "documentId"> & { readonly document: PresentingDocument }): React.JSX.Element {
  const { documentId, presenterId } = document;
  const selectManifest = useCallback((snapshot: SpaceSnapshot): PresentingDocumentManifest | undefined => snapshot.presenting.manifests[documentId], [documentId]);
  const selectPresenter = useCallback((snapshot: SpaceSnapshot) => snapshot.participants.roster.find((person) => person.participantId === presenterId)?.displayName, [presenterId]);
  const manifest = useSpaceSelector(selectManifest);
  const presenterName = useSpaceSelector(selectPresenter)?.split(/\s+/)[0] || "the presenter";
  const selfId = useSpaceSelector(selectSelfId);
  const pageCount = manifest?.pageCount ?? Math.max(1, document.page);
  const place = usePagePlace(document, presenterId === selfId, pageCount);
  const ready = manifest?.status === "ready";
  const page = ready ? manifest.pages.find((candidate) => candidate.page === place.page && candidate.width > 0 && candidate.height > 0) : undefined;
  const fileName = manifest?.fileName ?? "File";
  const label = `${fileName}, page ${place.page}`;

  if (mini) {
    return (
      <>
        {page?.imageUrl ? <PageImage frame={{ x: 0, y: 0, width, height }} key={page.page} label={label} url={page.imageUrl} /> : null}
        <Pressable accessibilityLabel={`Show ${fileName} in spotlight`} accessibilityRole="button" onPress={onShowInSpotlight} style={StyleSheet.absoluteFill} testID="tile.content.open" />
        <NameTag icon="file" name={fileName} testID="tile.content.name" />
      </>
    );
  }
  return (
    <>
      {page?.imageUrl ? <PageView documentId={documentId} height={height} label={label} page={page} place={place} selfId={selfId} url={page.imageUrl} width={width} /> : <FileNotice fileName={fileName} manifest={manifest} page={place.page} presenterName={presenterName} />}
      {ready ? <PageControls back={place.following ? undefined : { presenterName, onPress: place.backToPresenter }} onTurn={place.turn} page={place.page} pageCount={pageCount} /> : null}
    </>
  );
}

type PageViewProps = {
  readonly documentId: string;
  readonly page: PresentingDocumentPage;
  readonly place: PagePlace;
  readonly url: string;
  readonly label: string;
  readonly selfId: string | null;
  readonly width: number;
  readonly height: number;
};

/** The page and the ink on it. Two fingers zoom, one moves a zoomed page and a double tap zooms in and out. */
function PageView({ documentId, page, place, url, label, selfId, width, height }: PageViewProps): React.JSX.Element {
  const { top, bottom } = useControlInsets();
  const box = useMemo<PageBox>(() => ({ width, height, top, bottom }), [width, height, top, bottom]);
  const { zoom, view, look } = place;
  const target = useMemo(() => pageFrame(box, page, { zoom, view }), [box, page, zoom, view]);
  const frame = useGlide(target, `${page.page}:${width}x${height}:${top}:${bottom}`, place.following);

  // Where the fingers put the page. Reading it back from the page point in the middle would round a slow drag away.
  const held = useRef<Frame>(frame);
  const hold = () => {
    held.current = frame;
  };
  const move = (by: PageMove) => {
    const next = movePage(box, page, held.current, by);
    if (next.x === held.current.x && next.y === held.current.y && next.width === held.current.width) return;
    held.current = next;
    look(pagePart(box, page, next));
  };
  // These run in JavaScript, where the call's state is, not on the UI thread.
  const doubleTap = (at: { readonly x: number; readonly y: number }, finished: boolean) => {
    if (finished) look(toggleZoom(box, page, { zoom, view }, at));
  };
  const pan = ({ changeX, changeY }: { readonly changeX: number; readonly changeY: number }) => {
    move({ scale: 1, from: { x: 0, y: 0 }, to: { x: changeX, y: changeY } });
  };
  const pinch = ({ scaleChange, focalX, focalY }: { readonly scaleChange: number; readonly focalX: number; readonly focalY: number }) => {
    move({ scale: scaleChange, from: { x: focalX, y: focalY }, to: { x: focalX, y: focalY } });
  };
  const gesture = Gesture.Race(Gesture.Tap().numberOfTaps(2).runOnJS(true).onEnd(doubleTap), Gesture.Simultaneous(Gesture.Pan().runOnJS(true).averageTouches(true).onStart(hold).onChange(pan), Gesture.Pinch().runOnJS(true).onStart(hold).onChange(pinch)));
  return (
    <GestureDetector gesture={gesture}>
      <View collapsable={false} style={StyleSheet.absoluteFill} testID="tile.content.file">
        <PageImage frame={frame} key={page.page} label={label} url={url} />
        <PageInk documentId={documentId} frame={frame} height={height} page={page.page} selfId={selfId} width={width} />
      </View>
    </GestureDetector>
  );
}

/** Why there is no page to see yet, or at all. */
function FileNotice({ fileName, manifest, page, presenterName }: { readonly fileName: string; readonly manifest?: PresentingDocumentManifest; readonly page: number; readonly presenterName: string }): React.JSX.Element {
  const { colors } = useTheme();
  const failed = manifest?.status === "failed";
  const title = failed ? `Couldn’t open ${fileName}` : manifest?.status === "ready" ? `Page ${page} is still being prepared` : `${presenterName.charAt(0).toUpperCase()}${presenterName.slice(1)} is opening a file`;
  const detail = failed ? (manifest.failure?.message ?? "It may be password protected or damaged.") : manifest?.fileName;
  return (
    <View accessibilityLiveRegion="polite" accessibilityRole={failed ? "alert" : undefined} style={styles.notice} testID="file.notice">
      {failed ? null : <ActivityIndicator color={colors.textMuted} />}
      <ChalkText style={styles.centred} variant="bodyStrong">
        {title}
      </ChalkText>
      {detail ? (
        <ChalkText numberOfLines={3} style={styles.centred} tone="textMuted" variant="meta">
          {detail}
        </ChalkText>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  notice: { flex: 1, alignItems: "center", justifyContent: "center", gap: space[2], padding: space[6] },
  centred: { textAlign: "center" },
});
