import React from "react";
import { BoardFileStyles } from "./BoardFileStyles";
import type { PresentingDocumentManifest } from "@q9labsai/chalk-client";
import { useSelf, useSpaceClient } from "../../bindings/hooks";
import { usePhoneCall } from "../../internal/call-width";
import { cn } from "../../utils/cn";
import { ChalkMenu, ChalkMenuItem, ChalkMenuPrimitive } from "../chalk-ui";
import { StageIcon } from "./StageIcon";

/** Floating Board chrome shares the drawing tools' material: the popover colour, a strong hairline and the raised shadow. */
export const boardFloat = "pointer-events-auto border border-[var(--chalk-line-strong)] bg-[var(--chalk-popover)] text-[var(--chalk-text)] shadow-[var(--chalk-shadow)]";
const iconButton = "relative grid h-9 w-9 shrink-0 place-items-center rounded-full text-[var(--chalk-text)] transition-colors duration-150 focus-visible:outline focus-visible:outline-2 disabled:pointer-events-none chalk-file-btn chalk-file-icon";

type DocumentPage = PresentingDocumentManifest["pages"][number];

export interface DocumentToolbarProps {
  readonly documentId: string;
  readonly mine: boolean;
  readonly ready: boolean;
  readonly page: number;
  readonly pageCount: number;
  readonly pages: readonly DocumentPage[];
  readonly zoom: number;
  readonly presenterName: string;
  readonly browsing: boolean;
  readonly onDownload: () => Promise<void>;
  readonly onTurn: (page: number) => void;
  readonly onZoom: (zoom: number) => void;
  readonly onReturn: () => void;
  /** Opens the file picker for anyone who may present: the presenter replaces their file, anyone else puts theirs up instead. */
  readonly onPresentAnother?: () => void;
  /** Receives the element that holds the drawing entry, when drawing is offered. */
  readonly annotationSlot?: (element: HTMLElement | null) => void;
  /** Receives the element that holds the drawing tools, in the bottom row beside the page pill. */
  readonly toolsSlot?: (element: HTMLElement | null) => void;
}

function useRemove(documentId: string, mine: boolean) {
  const client = useSpaceClient();
  const self = useSelf();
  return mine || self.can("stopScreenOthers") ? () => void client.presenting.stop(documentId) : null;
}

/**
 * The file's chrome on the Board: drawing entry and one menu in the top-right corner, and the drawing tools with the page pill in one
 * bottom row, which wraps the pill under the tools when the Board is too narrow for both. A phone moves the page pill and the way back to the
 * top-left corner, opposite the menu, so the bottom holds only the tools.
 */
export function DocumentToolbar(props: DocumentToolbarProps): React.JSX.Element {
  const remove = useRemove(props.documentId, props.mine);
  const phone = usePhoneCall();
  const first = props.presenterName.split(/\s+/)[0] ?? props.presenterName;
  const pill = props.ready && props.pageCount > 1 ? <PagePill {...props} gridSide={phone ? "bottom" : "top"} /> : null;
  const back = props.browsing ? (
    <button type="button" className={cn(boardFloat, "flex h-9 items-center gap-1.5 rounded-full pl-2.5 pr-3 text-(length:--type-caption) font-semibold transition-transform chalk-file-btn")} onClick={props.onReturn}>
      <StageIcon name="chevron-left" size={16} />
      Back to {first}
    </button>
  ) : null;
  const bottomPill = phone ? null : pill;
  return (
    <div className="pointer-events-none absolute inset-0 z-20" role="toolbar" aria-label="File on the board">
      <BoardFileStyles />
      {phone ? (
        <div className="absolute left-3 top-3 flex flex-col items-start gap-2">
          {pill}
          {back}
        </div>
      ) : back ? (
        <div className="absolute inset-x-0 top-3 flex justify-center px-3">{back}</div>
      ) : null}
      <div className="absolute right-3 top-3 flex items-center gap-2">
        {props.annotationSlot ? <div ref={props.annotationSlot} className="chalk-file-entry pointer-events-auto flex shrink-0 items-center gap-1.5" data-part="document-annotation-entry" /> : null}
        {props.ready ? <DocumentMore {...props} remove={remove} /> : null}
      </div>
      {props.toolsSlot || bottomPill ? (
        <div className="absolute inset-x-0 bottom-3 flex flex-wrap items-center justify-center gap-2 px-3" data-part="board-file-bottom">
          {props.toolsSlot ? (
            // The annotation dock is built to cover its host; here it sits in the row as one more item.
            <div ref={props.toolsSlot} className="chalk-ann-row-slot" data-part="document-tools" />
          ) : null}
          {bottomPill}
        </div>
      ) : null}
    </div>
  );
}

/** The page pill: turn pages with the arrows, or open the page grid from the number. Its height matches the drawing tools beside it. */
function PagePill({ page, pageCount, pages, onTurn, gridSide }: DocumentToolbarProps & { readonly gridSide: "top" | "bottom" }): React.JSX.Element {
  return (
    <div className="flex shrink-0" data-part="document-page-pill">
      <div className={cn(boardFloat, "flex items-center rounded-full p-1")}>
        <button type="button" className={iconButton} aria-label="Previous page" disabled={page <= 1} onClick={() => onTurn(page - 1)}>
          <StageIcon name="chevron-left" size={18} />
        </button>
        <ChalkMenu
          side={gridSide}
          trigger={
            <button type="button" className="h-9 rounded-full px-2 text-center text-(length:--type-caption) font-semibold tabular-nums transition-colors focus-visible:outline focus-visible:outline-2 chalk-file-btn chalk-file-count" aria-label={`Page ${page} of ${pageCount}, show all pages`}>
              <span aria-live="polite">{page}</span> <span className="font-normal text-[var(--chalk-muted-text)]">/ {pageCount}</span>
            </button>
          }
        >
          <PageGrid pages={pages} page={page} onSelect={onTurn} />
        </ChalkMenu>
        <button type="button" className={iconButton} aria-label="Next page" disabled={page >= pageCount} onClick={() => onTurn(page + 1)}>
          <StageIcon name="chevron-right" size={18} />
        </button>
      </div>
    </div>
  );
}

function PageGrid({ pages, page, onSelect }: { readonly pages: readonly DocumentPage[]; readonly page: number; readonly onSelect: (page: number) => void }): React.JSX.Element {
  return (
    <div className="chalk-file-grid gap-2 p-1" role="group" aria-label="Pages">
      {pages.map((candidate) => (
        <ChalkMenuPrimitive.Item
          key={candidate.page}
          onClick={() => onSelect(candidate.page)}
          aria-label={`Page ${candidate.page}`}
          aria-current={candidate.page === page ? "page" : undefined}
          className="chalk-file-item flex flex-col items-center gap-1 rounded-(--corner-md) p-1 text-(length:--type-caption) tabular-nums text-[var(--chalk-muted-text)] transition-colors"
        >
          <span className="chalk-file-thumb block w-full overflow-hidden">
            {candidate.thumbnailUrl ? <img src={candidate.thumbnailUrl} alt="" draggable={false} className="block aspect-[8.5/11] w-full object-contain" /> : <span className="block aspect-[8.5/11] w-full bg-[var(--chalk-hover)]" />}
          </span>
          {candidate.page}
        </ChalkMenuPrimitive.Item>
      ))}
    </div>
  );
}

function DocumentMore({ mine, zoom, onZoom, onDownload, onPresentAnother, remove }: DocumentToolbarProps & { readonly remove: (() => void) | null }): React.JSX.Element {
  return (
    <ChalkMenu
      side="bottom"
      className="chalk-device-menu"
      trigger={
        <button type="button" className={cn(boardFloat, iconButton, "h-10 w-10")} aria-label="File options">
          <StageIcon name="more" size={18} />
        </button>
      }
    >
      {onPresentAnother ? <ChalkMenuItem onClick={onPresentAnother}>{mine ? "Replace file" : "Show my file instead"}</ChalkMenuItem> : null}
      {zoom < 400 ? <ChalkMenuItem onClick={() => onZoom(Math.min(400, zoom + 25))}>{mine ? "Zoom in" : "Zoom in for me"}</ChalkMenuItem> : null}
      {zoom !== 100 ? <ChalkMenuItem onClick={() => onZoom(100)}>Fit page</ChalkMenuItem> : null}
      <ChalkMenuItem onClick={() => void onDownload().catch(() => {})}>Download file</ChalkMenuItem>
      {remove ? <ChalkMenuItem onClick={remove}>Remove from board</ChalkMenuItem> : null}
    </ChalkMenu>
  );
}
