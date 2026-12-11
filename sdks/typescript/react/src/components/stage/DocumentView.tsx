"use client";

import React, { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { documentAnnotationFor, type ChatAttachment, type PresentingDocumentManifest, type SpaceClient } from "@q9labsai/chalk-client";
import { storedSurfaceColors } from "@q9labsai/chalk-whiteboard/surface";
import { usePresenting, useSelf, useSpaceClient } from "../../bindings/hooks";
import { usePhoneCall } from "../../internal/call-width";
import type { Participant } from "../participant-grid/ParticipantGrid";
import { DocumentPageArea, DocumentThumbnail } from "./DocumentPages";
import { DocumentToolbar } from "./DocumentToolbar";
import { useDocumentActions } from "./document-actions";
import { leave, shownView, type AwayView } from "./document-follow";
import type { StageDocument } from "./stage-items";

const DocumentAnnotationSurface = lazy(() => import("../screen-annotation/DocumentAnnotationSurface"));

export interface DocumentViewProps {
  readonly document: StageDocument;
  readonly people: readonly Participant[];
  readonly primary: boolean;
  readonly interactive: boolean;
  /** Present when the app offers drawing on shared content. */
  readonly annotation?: { readonly fontUrl?: string };
  readonly colorScheme?: "light" | "dark";
  /** How far down the phone's floating faces reach over the Board. */
  readonly floatClearance?: number;
}

export function documentSourceAttachment(manifest: PresentingDocumentManifest): ChatAttachment {
  return { attachmentId: manifest.attachmentId, fileName: manifest.fileName, mimeType: "application/pdf", byteLength: 0 };
}

export async function downloadDocumentSource(client: SpaceClient, manifest: PresentingDocumentManifest, fileName: string): Promise<void> {
  const url = await client.chat.files.resolveUrl(documentSourceAttachment(manifest));
  // Fetch the bytes so cross-origin image/PDF URLs save instead of navigating; the download attribute is ignored there.
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error(`Document download failed (${response.status})`);
  const blobUrl = URL.createObjectURL(await response.blob());
  const link = window.document.createElement("a");
  link.href = blobUrl;
  link.download = fileName;
  window.document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 30_000);
  }
}

export function documentKeyTurnEvent(event: Pick<KeyboardEvent, "key" | "target" | "defaultPrevented">): boolean {
  if (event.defaultPrevented || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return false;
  const target = event.target;
  return !(target instanceof HTMLElement && target.closest('input, textarea, select, [contenteditable="true"]'));
}

/** The lazy Document renderer. Sync owns the presenter's page; browsing away is local viewer state. */
export function DocumentView({ document, people, primary, interactive, annotation, colorScheme = "dark", floatClearance = 0 }: DocumentViewProps): React.JSX.Element {
  const client = useSpaceClient();
  const self = useSelf();
  const { presentAnother: onPresentAnother } = useDocumentActions();
  const presenting = usePresenting();
  const manifest = presenting.manifests[document.documentId] as PresentingDocumentManifest | undefined;
  const presenter = people.find((person) => person.id === document.presenterId);
  const mine = self.participantId === document.presenterId;
  // A student follows the presenter's page and zoom until they turn, zoom or pan away; the presenter is always where they are.
  const [away, setAway] = useState<AwayView>(null);
  const [returns, setReturns] = useState(0);
  const presenterView = { page: document.page, zoom: document.zoom };
  const shown = shownView(presenterView, mine ? null : away);
  const pageCount = manifest?.pageCount ?? document.pageCount ?? Math.max(1, document.page);
  const page = shown.page;
  const ready = manifest?.status === "ready";
  const pageInfo = manifest?.pages.find((candidate) => candidate.page === page);
  const zoom = shown.zoom;
  const fileName = manifest?.fileName ?? document.fileName ?? "Document";
  const presenterName = presenter?.displayName ?? "Presenter";

  const download = useCallback(async () => {
    if (!manifest) throw new Error("The document is not ready.");
    await downloadDocumentSource(client, manifest, fileName);
  }, [client, fileName, manifest]);

  const turn = useCallback(
    (next: number) => {
      const bounded = Math.max(1, Math.min(pageCount, next));
      if (mine) void client.presenting.setPage(document.documentId, bounded);
      else setAway((current) => leave({ page: document.page, zoom: document.zoom }, current, { page: bounded }));
    },
    [client, document.documentId, document.page, document.zoom, mine, pageCount],
  );

  const zoomTo = useCallback(
    (next: number) => {
      if (mine) void client.presenting.setZoom(document.documentId, next);
      else setAway((current) => leave({ page: document.page, zoom: document.zoom }, current, { zoom: next }));
    },
    [client, document.documentId, document.page, document.zoom, mine],
  );

  const pan = useCallback(() => {
    if (!mine) setAway((current) => (current?.panned ? current : leave({ page: document.page, zoom: document.zoom }, current, { panned: true })));
  }, [document.page, document.zoom, mine]);

  const backToPresenter = useCallback(() => {
    setAway(null);
    setReturns((count) => count + 1);
  }, []);

  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [subscription] Arrow keys are the presenter-only page-turn shortcut while the Document is primary; removed with the tile.
  useEffect(() => {
    if (!mine || !primary || !interactive) return;
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
      const target = event.target;
      if (target instanceof HTMLElement && target.closest('input, textarea, select, [contenteditable="true"]')) return;
      event.preventDefault();
      turn(document.page + (event.key === "ArrowRight" ? 1 : -1));
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [document.page, interactive, mine, primary, turn]);

  if (!primary) {
    return <DocumentThumbnail documentId={document.documentId} fileName={fileName} page={page} ready={ready} imageUrl={pageInfo?.imageUrl} />;
  }

  return (
    <PrimaryDocument
      draw={interactive && ready ? drawing(annotation, self, people) : undefined}
      colorScheme={colorScheme}
      floatClearance={floatClearance}
      documentId={document.documentId}
      manifest={manifest}
      fileName={fileName}
      page={page}
      pageCount={pageCount}
      pageImageUrl={pageInfo?.imageUrl}
      zoom={zoom}
      mine={mine}
      ready={ready}
      interactive={interactive}
      following={shown.following}
      presenterName={presenterName}
      viewKey={returns}
      onPan={mine ? undefined : pan}
      onReturn={backToPresenter}
      onPresentAnother={onPresentAnother}
      onClose={() => void client.presenting.stop(document.documentId)}
      onTurn={turn}
      onZoom={zoomTo}
      onDownload={download}
    />
  );
}

interface Drawing {
  readonly fontUrl?: string;
  readonly actorId: string;
  readonly actorName: string;
  readonly people: readonly { readonly id: string; readonly name: string }[];
}

function drawing(annotation: DocumentViewProps["annotation"], self: ReturnType<typeof useSelf>, people: readonly Participant[]): Drawing | undefined {
  if (!annotation || !self.participantId) return undefined;
  return { ...annotation, actorId: self.participantId, actorName: self.displayName ?? "You", people: people.map((person) => ({ id: person.id, name: person.displayName })) };
}

interface PrimaryDocumentProps {
  readonly draw?: Drawing;
  readonly colorScheme: "light" | "dark";
  readonly floatClearance: number;
  readonly documentId: string;
  readonly manifest: PresentingDocumentManifest | undefined;
  readonly fileName: string;
  readonly page: number;
  readonly pageCount: number;
  readonly pageImageUrl: string | undefined;
  readonly zoom: number;
  readonly mine: boolean;
  readonly ready: boolean;
  readonly interactive: boolean;
  readonly following: boolean;
  readonly presenterName: string;
  readonly onPresentAnother?: () => void;
  readonly onClose: () => void;
  readonly onDownload: () => Promise<void>;
  /** Changes when a student goes back to the presenter, so a panned page returns to its start. */
  readonly viewKey: number;
  readonly onPan?: () => void;
  readonly onReturn: () => void;
  readonly onTurn: (page: number) => void;
  readonly onZoom: (zoom: number) => void;
}

/** The page keeps this much air below the chrome and faces over it. */
const AIR = 16;
/** Chrome rows start 12px in and the tallest, a touch control, is 44px. */
const CHROME_BOTTOM = 56;
/** A phone stacks the page pill and the way back in the top-left corner: 12 + 54 + 8 + 46. */
const PHONE_CHROME_BOTTOM = 120;

/** The file on the Board: the page sits on this person's board surface, with floating chrome over it and ink pinned to each page. */
function PrimaryDocument(props: PrimaryDocumentProps): React.JSX.Element {
  const client = useSpaceClient();
  const phone = usePhoneCall();
  const pages = props.manifest?.pages ?? [];
  const [inkHost, setInkHost] = useState<HTMLElement | null>(null);
  const [entryHost, setEntryHost] = useState<HTMLElement | null>(null);
  const [dockHost, setDockHost] = useState<HTMLElement | null>(null);
  const draw = props.draw;
  const pill = props.interactive && props.ready && props.pageCount > 1;
  const surface = storedSurfaceColors(props.colorScheme);
  // On a phone the floating faces sit over the Board's top-right corner, so the page starts below them as well as below the chrome.
  const room = { top: Math.max(phone ? PHONE_CHROME_BOTTOM : CHROME_BOTTOM, props.floatClearance) + AIR, below: Boolean(draw) || (pill && !phone) };
  return (
    <div className="relative h-full w-full overflow-hidden" style={{ backgroundColor: surface.fill, color: surface.ink }} data-document-viewer data-document-id={props.documentId} data-part="board-file">
      <DocumentPageArea
        manifest={props.manifest}
        fileName={props.fileName}
        page={props.page}
        imageUrl={props.pageImageUrl}
        zoom={props.zoom}
        mine={props.mine}
        presenterName={props.presenterName}
        room={room}
        viewKey={props.viewKey}
        onPan={props.onPan}
        onClose={props.onClose}
        onChooseAnother={props.mine ? props.onPresentAnother : undefined}
        inkRef={draw ? setInkHost : undefined}
      />
      {props.interactive ? (
        <DocumentToolbar
          documentId={props.documentId}
          mine={props.mine}
          ready={props.ready}
          page={props.page}
          pageCount={props.pageCount}
          pages={pages}
          zoom={props.zoom}
          presenterName={props.presenterName}
          browsing={!props.following}
          onDownload={props.onDownload}
          onTurn={props.onTurn}
          onZoom={props.onZoom}
          onReturn={props.onReturn}
          onPresentAnother={props.onPresentAnother}
          annotationSlot={draw ? setEntryHost : undefined}
          toolsSlot={draw ? setDockHost : undefined}
        />
      ) : null}
      {draw ? (
        <Suspense fallback={null}>
          <DocumentAnnotationSurface
            client={documentAnnotationFor(client)}
            documentId={props.documentId}
            page={props.page}
            presenterName={props.presenterName}
            actorId={draw.actorId}
            actorName={draw.actorName}
            people={draw.people}
            fontUrl={draw.fontUrl}
            zoomed={props.zoom !== 100}
            hosts={{ ink: inkHost, entry: entryHost, dock: dockHost }}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
