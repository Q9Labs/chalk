import React from "react";
import type { PresentingDocumentManifest } from "@q9labsai/chalk-client";
import { useSelf, useSpaceClient } from "../../bindings/hooks";
import { usePhoneCall } from "../../internal/call-width";
import { cn } from "../../utils/cn";
import { ChalkMenu, ChalkMenuItem, ChalkMenuPrimitive } from "../chalk-ui";
import { StageIcon } from "./StageIcon";

/** Floating Board chrome shares the drawing tools' material: the popover colour, a strong hairline and the raised shadow. */
export const boardFloat = "pointer-events-auto border border-[var(--chalk-line-strong)] bg-[var(--chalk-popover)] text-[var(--chalk-text)] shadow-[var(--chalk-shadow)]";
const iconButton =
  "relative grid h-9 w-9 shrink-0 place-items-center rounded-full text-[var(--chalk-text)] transition-[background-color,opacity] duration-150 [@media(hover:hover)]:hover:bg-[var(--chalk-hover)] active:scale-[0.96] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--chalk-focus)] disabled:pointer-events-none disabled:opacity-35 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11";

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
    <button type="button" className={cn(boardFloat, "flex h-9 items-center gap-1.5 rounded-full pl-2.5 pr-3.5 text-(length:--type-caption) font-semibold transition-transform active:scale-[0.97] [@media(pointer:coarse)]:h-11")} onClick={props.onReturn}>
      <StageIcon name="chevron-left" size={16} />
      Back to {first}
    </button>
  ) : null;
  const bottomPill = phone ? null : pill;
  return (
    <div className="pointer-events-none absolute inset-0 z-20" role="toolbar" aria-label="File on the board">
      {phone ? (
        <div className="absolute left-3 top-3 flex flex-col items-start gap-2">
          {pill}
          {back}
        </div>
      ) : back ? (
        <div className="absolute inset-x-0 top-3 flex justify-center px-3">{back}</div>
      ) : null}
      <div className="absolute right-3 top-3 flex items-center gap-2">
        {props.annotationSlot ? <div ref={props.annotationSlot} className="pointer-events-auto flex shrink-0 items-center gap-1.5 empty:hidden" data-part="document-annotation-entry" /> : null}
        {props.ready ? <DocumentMore {...props} remove={remove} /> : null}
      </div>
      {props.toolsSlot || bottomPill ? (
        <div className="absolute inset-x-0 bottom-3 flex flex-wrap items-center justify-center gap-2 px-3" data-part="board-file-bottom">
          {props.toolsSlot ? (
            // The annotation dock is built to cover its host; here it sits in the row as one more item.
            <div ref={props.toolsSlot} className="pointer-events-none hidden min-w-0 max-w-full has-[.chalk-ann-float:not(:empty)]:flex [&>.chalk-ann-dock]:static! [&>.chalk-ann-dock]:[container-type:normal]!" data-part="document-tools" />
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
            <button
              type="button"
              className="h-9 min-w-16 rounded-full px-2 text-center text-(length:--type-caption) font-semibold tabular-nums transition-colors [@media(hover:hover)]:hover:bg-[var(--chalk-hover)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--chalk-focus)] [@media(pointer:coarse)]:h-11"
              aria-label={`Page ${page} of ${pageCount}, show all pages`}
            >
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
    <div className="grid max-h-[min(60vh,420px)] w-[min(80vw,344px)] grid-cols-3 gap-2 overflow-y-auto p-1" role="group" aria-label="Pages">
      {pages.map((candidate) => (
        <ChalkMenuPrimitive.Item
          key={candidate.page}
          onClick={() => onSelect(candidate.page)}
          aria-label={`Page ${candidate.page}`}
          aria-current={candidate.page === page ? "page" : undefined}
          className="group flex flex-col items-center gap-1 rounded-(--corner-md) p-1 text-(length:--type-caption) tabular-nums text-[var(--chalk-muted-text)] transition-colors [@media(hover:hover)]:hover:bg-[var(--chalk-hover)] aria-[current=page]:text-[var(--chalk-text)]"
        >
          <span className="block w-full overflow-hidden rounded-(--corner-sm) ring-1 ring-[var(--chalk-line)] group-aria-[current=page]:ring-2 group-aria-[current=page]:ring-[var(--chalk-text)]">
            {candidate.thumbnailUrl ? <img src={candidate.thumbnailUrl} alt="" draggable={false} className="block aspect-[8.5/11] w-full bg-[var(--chalk-paper)] object-contain" /> : <span className="block aspect-[8.5/11] w-full bg-[var(--chalk-hover)]" />}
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
