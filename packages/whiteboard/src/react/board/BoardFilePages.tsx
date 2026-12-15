import { Dialog } from "@base-ui/react/dialog";
import { useState, type RefObject } from "react";
import type { WhiteboardEngineHandle } from "../WhiteboardCanvas";
import type { BinaryFileData, DataURL, FileId, OrderedExcalidrawElement } from "../../collab/types";
import { blobToDataURL } from "../../collab/files";
import { BOARD_PAGE_CAP, type BoardFileSource } from "./board-pages";
import { clampPageRange, pageSlots, type PageRange } from "./board-page-layout";

// Placing pages and the page picker load when someone picks a file, so they stay out of the Board's first load.

async function contentFileId(blob: Blob): Promise<FileId> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
  return [...digest.slice(0, 20)].map((byte) => byte.toString(16).padStart(2, "0")).join("") as FileId;
}

/** Places the pages one at a time as their images arrive, each locked so ink goes over it and erasers pass it by. */
export async function placePages(engine: WhiteboardEngineHandle, source: BoardFileSource, range: PageRange, signal: AbortSignal, onPlaced: (done: number) => void): Promise<void> {
  const { api, excalidraw } = engine;
  const wanted = source.pages.filter((page) => page.page >= range.from && page.page <= range.to);
  const slots = pageSlots(
    api.getSceneElements().filter((element) => !element.isDeleted),
    wanted,
  );
  let done = 0;
  for (const slot of slots) {
    const blob = await source.load(slot.page, signal);
    if (signal.aborted) return;
    const id = await contentFileId(blob);
    const file: BinaryFileData = { id, mimeType: blob.type as BinaryFileData["mimeType"], dataURL: (await blobToDataURL(blob)) as DataURL, created: Date.now() };
    if (signal.aborted) return;
    api.addFiles([file]);
    const [element] = excalidraw.convertToExcalidrawElements([{ type: "image", x: slot.x, y: slot.y, width: slot.width, height: slot.height, fileId: id, status: "pending", locked: true, customData: { chalkPage: { fileName: source.fileName, page: slot.page } } }], { regenerateIds: true });
    if (!element) throw new Error("The page could not be placed.");
    api.updateScene({ elements: [...api.getSceneElementsIncludingDeleted(), element as OrderedExcalidrawElement], captureUpdate: excalidraw.CaptureUpdateAction.IMMEDIATELY });
    if (done === 0) api.scrollToContent(element, { fitToViewport: true, viewportZoomFactor: 0.9, maxZoom: 1, animate: true });
    done += 1;
    onPlaced(done);
  }
}

export function pagesLabel(range: PageRange): string {
  return range.from === range.to ? `page ${range.from}` : `pages ${range.from} to ${range.to}`;
}

export function PagePicker({ source, sheet, container, onPick, onCancel }: { readonly source: BoardFileSource; readonly sheet: boolean; readonly container: RefObject<HTMLElement | null>; readonly onPick: (range: PageRange) => void; readonly onCancel: () => void }) {
  const [from, setFrom] = useState(1);
  const [to, setTo] = useState(BOARD_PAGE_CAP);
  const range = clampPageRange(source.pageCount, from, to);
  const thumbnails = source.pages.filter((page) => page.page >= range.from && page.page <= range.to && page.thumbnailUrl);
  return (
    <Dialog.Root open onOpenChange={(open) => (open ? undefined : onCancel())}>
      <Dialog.Portal container={container}>
        <Dialog.Backdrop className="chalk-board-scrim" />
        <Dialog.Popup className="chalk-board-dialog chalk-board-pages" data-sheet={sheet || undefined}>
          <Dialog.Title className="chalk-board-dialog-title">Which pages go on the board?</Dialog.Title>
          <Dialog.Description className="chalk-board-dialog-body">
            {source.fileName} has {source.pageCount} pages. Add up to {BOARD_PAGE_CAP} at a time, so the board stays quick for everyone. You can add more later.
          </Dialog.Description>
          <div className="chalk-board-pages-range">
            <label>
              From page
              <input type="number" inputMode="numeric" min={1} max={source.pageCount} value={from} onChange={(event) => setFrom(event.currentTarget.valueAsNumber)} onBlur={() => setFrom(range.from)} />
            </label>
            <label>
              to
              <input type="number" inputMode="numeric" min={range.from} max={Math.min(source.pageCount, range.from + BOARD_PAGE_CAP - 1)} value={to} onChange={(event) => setTo(event.currentTarget.valueAsNumber)} onBlur={() => setTo(range.to)} />
            </label>
          </div>
          {thumbnails.length ? (
            <div className="chalk-board-pages-strip" aria-hidden="true">
              {thumbnails.map((page) => (
                <img key={page.page} src={page.thumbnailUrl} alt="" loading="lazy" />
              ))}
            </div>
          ) : null}
          <div className="chalk-board-dialog-actions">
            <Dialog.Close type="button">Cancel</Dialog.Close>
            <button type="button" className="chalk-board-dialog-primary" onClick={() => onPick(range)}>
              Add {pagesLabel(range)}
            </button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
