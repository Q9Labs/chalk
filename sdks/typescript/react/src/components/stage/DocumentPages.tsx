import React from "react";
import type { PresentingDocumentManifest } from "@q9labsai/chalk-client";
import { cn } from "../../utils/cn";
import { FileTypeBadge } from "./FileTypeBadge";
import { StageIcon } from "./StageIcon";

/** The side-strip tile for a Document that is not primary: a bare page thumbnail. */
export function DocumentThumbnail({ documentId, fileName, page, ready, imageUrl }: { readonly documentId: string; readonly fileName: string; readonly page: number; readonly ready: boolean; readonly imageUrl?: string }): React.JSX.Element {
  return (
    <div className="relative flex h-full w-full items-center justify-center overflow-hidden bg-[var(--chalk-app-tile-base)] p-1.5 text-[var(--chalk-on-overlay)]" data-document-viewer data-document-id={documentId}>
      {ready && imageUrl ? <img src={imageUrl} alt={`${fileName}, page ${page}`} draggable={false} className="max-h-full max-w-full object-contain" /> : <FileTypeBadge fileName={fileName} className="h-9 min-w-8" />}
    </div>
  );
}

export function DocumentPageArea({
  manifest,
  fileName,
  page,
  imageUrl,
  zoom,
  mine,
  presenterName,
  roomForPill = false,
  viewKey,
  onPan,
  onClose,
  onChooseAnother,
  inkRef,
  dockRef,
}: {
  readonly manifest?: PresentingDocumentManifest;
  readonly fileName: string;
  readonly page: number;
  readonly imageUrl?: string;
  readonly zoom: number;
  readonly mine: boolean;
  readonly presenterName: string;
  /** Keep the page clear of the floating page pill. */
  readonly roomForPill?: boolean;
  /** A new key starts the zoomed page from its top again. */
  readonly viewKey?: number;
  /** The person moved a zoomed page. The page never scrolls itself (a new key starts at the top), so every scroll is theirs. */
  readonly onPan?: () => void;
  readonly onClose: () => void;
  readonly onChooseAnother?: () => void;
  /** Receive the box over the page image, and the page area, for drawing. */
  readonly inkRef?: (element: HTMLElement | null) => void;
  readonly dockRef?: (element: HTMLElement | null) => void;
}): React.JSX.Element {
  const content = <PageContent page={page} imageUrl={imageUrl} fileName={fileName} zoom={zoom} inkRef={inkRef} />;
  // The sheet keeps clear of the corner menu above, and of the page pill and drawing tools stacked below it.
  const below = (roomForPill ? 1 : 0) + (dockRef ? 1 : 0);
  const inset = cn("px-4 pt-16 sm:px-16", below === 2 ? "pb-[calc(var(--space-16)+var(--space-14))]" : below === 1 ? "pb-16" : "pb-6");
  return (
    <div className="absolute inset-0">
      {/* The drawing tools float at the bottom, just above the page pill. */}
      {dockRef ? <div ref={dockRef} className={cn("pointer-events-none absolute inset-x-0 top-0 z-30", roomForPill ? "bottom-14" : "bottom-1")} data-part="document-tools" /> : null}
      {manifest?.status === "preparing" || !manifest ? (
        <DocumentPreparing manifest={manifest} fileName={fileName} mine={mine} presenterName={presenterName} />
      ) : manifest.status === "failed" ? (
        <div className="absolute inset-0 grid place-items-center p-6">
          <div role="alert" className="flex max-w-80 flex-col items-center gap-1.5 text-center">
            <StageIcon name="info" size={22} />
            <h3 className="mt-1.5 text-sm font-semibold" style={{ letterSpacing: "normal" }}>{`Couldn't open ${fileName}`}</h3>
            <p className="text-(length:--type-caption) text-[var(--chalk-muted-text)]">{manifest.failure?.message ?? "It may be password protected or damaged."}</p>
            <div className="mt-2.5 flex gap-2">
              <button type="button" className="flex h-9 items-center rounded-full bg-[var(--chalk-hover)] px-3.5 text-(length:--type-caption) font-medium" onClick={onClose}>
                Remove from board
              </button>
              {onChooseAnother ? (
                <button type="button" className="flex h-9 items-center rounded-full bg-[var(--chalk-text)] px-3.5 text-(length:--type-caption) font-medium text-[var(--chalk-canvas)]" onClick={onChooseAnother}>
                  Choose another file
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : zoom === 100 ? (
        <div className={cn("absolute inset-0 flex items-center justify-center", inset)}>{content}</div>
      ) : (
        <div key={viewKey} className={cn("absolute inset-0 overflow-auto", inset)} data-part="document-zoomed" onScroll={onPan}>
          {content}
        </div>
      )}
    </div>
  );
}

function DocumentPreparing({ manifest, fileName, mine, presenterName }: { readonly manifest?: PresentingDocumentManifest; readonly fileName: string; readonly mine: boolean; readonly presenterName: string }): React.JSX.Element {
  const percent = preparedPercent(manifest);
  const first = presenterName.split(/\s+/)[0] ?? presenterName;
  return (
    <div className="absolute inset-0 flex items-center justify-center px-4 pb-6 pt-16 sm:px-16">
      <div className="relative h-full max-w-full overflow-hidden rounded-sm bg-[var(--chalk-surface)]" style={{ aspectRatio: "850 / 1100" }} aria-hidden="true">
        {[12, 20, 28, 36, 44, 52, 60, 68].map((top) => (
          <i key={top} className="absolute left-[12%] right-[12%] h-2.5 animate-pulse rounded-full bg-[var(--chalk-hover)]" style={{ top: `${top}%` }} />
        ))}
      </div>
      <div className="absolute inset-0 grid place-items-center">
        <div role="status" className="flex max-w-[80%] flex-col items-center gap-2.5 rounded-2xl bg-[var(--chalk-popover)] px-5 py-4 text-center text-[var(--chalk-text)] shadow-[var(--chalk-shadow)]">
          <span className="h-[22px] w-[22px] animate-spin rounded-full border-[2.5px] border-[var(--chalk-line)] border-t-[var(--chalk-text)] motion-reduce:animate-none" aria-hidden="true" />
          <b className="text-sm font-semibold">{mine ? "Preparing your file" : `${first} is opening a file`}</b>
          <span className="text-(length:--type-caption) text-[var(--chalk-muted-text)]">{fileName}</span>
          {mine ? (
            <div className="h-1 w-44 overflow-hidden rounded-full bg-[var(--chalk-line)]">
              <div className="h-full rounded-full bg-[var(--chalk-text)] transition-[width]" style={{ width: `${Math.max(8, percent ?? 8)}%` }} />
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function PageContent({ page, imageUrl, fileName, zoom, inkRef }: { readonly page: number; readonly imageUrl?: string; readonly fileName: string; readonly zoom: number; readonly inkRef?: (element: HTMLElement | null) => void }): React.JSX.Element {
  if (!imageUrl) {
    return (
      <div role="status" className="rounded-xl bg-[var(--chalk-surface)] px-4 py-3 text-sm text-[var(--chalk-muted-text)]">
        Page {page} is still being prepared
      </div>
    );
  }
  const fit = zoom === 100;
  // The ink box is the image box, so the fitted page maps the same way in both.
  return (
    <div className={fit ? "relative h-full w-full" : "relative shrink-0"} style={fit ? undefined : { width: `${zoom}%` }}>
      <img src={imageUrl} alt={`${fileName}, page ${page}`} draggable={false} className={fit ? "h-full w-full object-contain drop-shadow-xl" : "block w-full drop-shadow-xl"} />
      {inkRef ? <div ref={inkRef} className="absolute inset-0" data-part="document-annotation-ink" /> : null}
    </div>
  );
}

function preparedPercent(manifest?: PresentingDocumentManifest): number | null {
  if (!manifest || manifest.status !== "preparing" || !manifest.pageCount) return null;
  const readyPages = manifest.pages.filter((candidate) => candidate.status === "ready").length;
  return Math.max(1, Math.round((readyPages / manifest.pageCount) * 100));
}
