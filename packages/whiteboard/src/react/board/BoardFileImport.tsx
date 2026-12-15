import { Dialog } from "@base-ui/react/dialog";
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { WhiteboardEngineHandle } from "../WhiteboardCanvas";
import type { BinaryFileData, DataURL, FileId, OrderedExcalidrawElement } from "../../collab/types";
import { blobToDataURL } from "../../collab/files";
import { BOARD_PAGE_CAP, BoardFileRefusal, clampPageRange, isBoardPage, pagePenColor, pageSlots, placesWhole, type BoardFileImport, type BoardFileSource, type PageRange } from "./board-pages";
import type { BoardToast } from "./board-toasts";
import type { BoardSurface, CallTheme, PenColor } from "./board-model";

type Progress = { readonly fileName: string; readonly done: number; readonly total: number | null };

async function contentFileId(blob: Blob): Promise<FileId> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
  return [...digest.slice(0, 20)].map((byte) => byte.toString(16).padStart(2, "0")).join("") as FileId;
}

/** Places the pages one at a time as their images arrive, each locked so ink goes over it and erasers pass it by. */
async function placePages(engine: WhiteboardEngineHandle, source: BoardFileSource, range: PageRange, signal: AbortSignal, onPlaced: (done: number) => void): Promise<void> {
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

function pagesLabel(range: PageRange): string {
  return range.from === range.to ? `page ${range.from}` : `pages ${range.from} to ${range.to}`;
}

function PagePicker({ source, sheet, container, onPick, onCancel }: { readonly source: BoardFileSource; readonly sheet: boolean; readonly container: RefObject<HTMLElement | null>; readonly onPick: (range: PageRange) => void; readonly onCancel: () => void }) {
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

/**
 * Add a file on the Board: the person picks a PDF, slides or an image, the host renders its pages, and they land on
 * the canvas as locked pages everyone can write over. A long file asks which pages first.
 */
export function useBoardFileImport({
  engine,
  importFile,
  toast,
  sheet,
  container,
  pen,
}: {
  readonly engine: WhiteboardEngineHandle | null;
  readonly importFile: BoardFileImport | undefined;
  readonly toast: (toast: BoardToast) => void;
  readonly sheet: boolean;
  readonly container: RefObject<HTMLElement | null>;
  /** The person's pen, which turns red when its Ink would vanish on white pages. */
  readonly pen: { readonly color: PenColor; readonly surface: BoardSurface; readonly theme: CallTheme; readonly setColor: (color: PenColor) => void };
}): { readonly choose: (() => void) | undefined; readonly busy: Progress | null; readonly ui: ReactNode } {
  const input = useRef<HTMLInputElement>(null);
  const transfer = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState<Progress | null>(null);
  const [picking, setPicking] = useState<BoardFileSource | null>(null);
  useEffect(() => () => transfer.current?.abort(), []);

  const place = useCallback(
    async (source: BoardFileSource, range: PageRange, signal: AbortSignal) => {
      if (!engine) return;
      const total = range.to - range.from + 1;
      setBusy({ fileName: source.fileName, done: 0, total });
      await placePages(engine, source, range, signal, (done) => setBusy({ fileName: source.fileName, done, total }));
      if (signal.aborted) return;
      const color = pagePenColor(pen.color, pen.surface, pen.theme);
      if (color !== pen.color) pen.setColor(color);
      toast({ type: "success", message: `Added ${pagesLabel(range)} of ${source.fileName}${color !== pen.color ? ". Your pen is red so it shows on the pages" : ""}` });
    },
    [engine, pen, toast],
  );

  const run = useCallback(
    async (work: (signal: AbortSignal) => Promise<void>, fileName: string) => {
      transfer.current?.abort();
      const controller = new AbortController();
      transfer.current = controller;
      try {
        await work(controller.signal);
      } catch (error) {
        if (controller.signal.aborted) return;
        console.warn("Board file import failed.", { operation: "importFile", error });
        toast({ type: "error", duration: 8000, message: error instanceof BoardFileRefusal ? error.message : `Could not add ${fileName} to the board. Try again.` });
      } finally {
        if (transfer.current === controller) {
          transfer.current = null;
          setBusy(null);
        }
      }
    },
    [toast],
  );

  const start = useCallback(
    (file: File) => {
      if (!importFile) return;
      void run(async (signal) => {
        setBusy({ fileName: file.name, done: 0, total: null });
        const source = await importFile.prepare(file, signal);
        if (signal.aborted) return;
        if (placesWhole(source.pageCount)) await place(source, { from: 1, to: source.pageCount }, signal);
        else setPicking(source);
      }, file.name);
    },
    [importFile, place, run],
  );

  const pick = (range: PageRange) => {
    const source = picking;
    setPicking(null);
    if (source) void run((signal) => place(source, range, signal), source.fileName);
  };

  const choose = useCallback(() => input.current?.click(), []);
  const ui = importFile ? (
    <>
      <input
        ref={input}
        type="file"
        accept={importFile.accept}
        hidden
        aria-hidden="true"
        tabIndex={-1}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) start(file);
        }}
      />
      {picking ? <PagePicker source={picking} sheet={sheet} container={container} onPick={pick} onCancel={() => setPicking(null)} /> : null}
    </>
  ) : null;
  return { choose: importFile && engine ? choose : undefined, busy, ui };
}

/** Takes every placed file page off the board in one step, which Undo brings back. */
export function removeBoardPages(engine: WhiteboardEngineHandle): number {
  const { api, excalidraw } = engine;
  let removed = 0;
  const elements = api.getSceneElementsIncludingDeleted().map((element) => {
    if (element.isDeleted || !isBoardPage(element)) return element;
    removed += 1;
    return excalidraw.newElementWith(element, { isDeleted: true });
  });
  if (removed) api.updateScene({ elements, captureUpdate: excalidraw.CaptureUpdateAction.IMMEDIATELY });
  return removed;
}

export function busyLabel(progress: Progress): string {
  if (progress.total === null) return `Getting ${progress.fileName} ready`;
  return `Adding page ${Math.min(progress.total, progress.done + 1)} of ${progress.total}`;
}
