import { Dialog } from "@base-ui/react/dialog";
import { useEffect, useId, useRef, useState, type RefObject } from "react";
import type { WhiteboardEngineHandle } from "../WhiteboardCanvas";
import type { BinaryFileData, DataURL, FileId, OrderedExcalidrawElement } from "../../collab/types";
import { BOARD_PAGE_CAP, clampPageRange, pagePenColor, pagesLabel, pageSlots, placesWhole, type PageRange } from "./board-page-plan";
import type { BoardFileImport, BoardFileProgress, BoardFileSource, BoardPen } from "./board-pages";
import type { BoardToast } from "./board-toasts";

// Everything after a person picks a file: preparing it, the page picker and placing pages. It loads only then, so it
// stays out of the Board's first load, and it imports only React, the dialog the call already loads, its own page
// plan and types, so its chunk shares no code with the Board's own.

const dataURL = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("The page image could not be read."));
    reader.readAsDataURL(blob);
  });

async function contentFileId(blob: Blob): Promise<FileId> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
  return Array.from(digest.slice(0, 20), (byte) => byte.toString(16).padStart(2, "0")).join("") as FileId;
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
    const file: BinaryFileData = { id, mimeType: blob.type as BinaryFileData["mimeType"], dataURL: (await dataURL(blob)) as DataURL, created: Date.now() };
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

const PICKER_STYLES = `
.chalk-board-dialog-actions .chalk-board-dialog-primary {background:var(--chalk-text); color:var(--chalk-popover);}
.chalk-board-pages {width:min(420px, calc(100% - 24px));}
.chalk-board-pages-range {display:flex; gap:12px;}
.chalk-board-pages-range label {flex:1; display:grid; gap:6px; font-size:13px; font-weight:600; color:var(--chalk-muted-text);}
.chalk-board-pages-range input {height:40px; padding:0 12px; border-radius:var(--corner-lg, 12px); border:1px solid var(--chalk-line-strong); background:transparent; color:var(--chalk-text); font:inherit; font-size:15px; font-variant-numeric:tabular-nums;}
.chalk-board-pages-range input:focus-visible {outline:2px solid var(--chalk-focus); outline-offset:1px;}
.chalk-board-pages-strip {display:flex; gap:6px; overflow-x:auto; padding-bottom:2px;}
.chalk-board-pages-strip img {height:72px; width:auto; flex:none; border-radius:4px; border:1px solid var(--chalk-line); background:#fff;}
`;

function PagePicker({ source, sheet, container, onPick, onCancel }: { readonly source: BoardFileSource; readonly sheet: boolean; readonly container: RefObject<HTMLElement | null>; readonly onPick: (range: PageRange) => void; readonly onCancel: () => void }) {
  const [from, setFrom] = useState(1);
  const [to, setTo] = useState(BOARD_PAGE_CAP);
  const range = clampPageRange(source.pageCount, from, to);
  // A plain description keeps the Board's own dialog code out of this chunk.
  const described = useId();
  const thumbnails = source.pages.filter((page) => page.page >= range.from && page.page <= range.to && page.thumbnailUrl);
  return (
    <Dialog.Root open onOpenChange={(open) => (open ? undefined : onCancel())}>
      <style href="chalk-board-pages" precedence="default">
        {PICKER_STYLES}
      </style>
      <Dialog.Portal container={container}>
        <Dialog.Backdrop className="chalk-board-scrim" />
        <Dialog.Popup className="chalk-board-dialog chalk-board-pages" data-sheet={sheet || undefined} aria-describedby={described}>
          <Dialog.Title className="chalk-board-dialog-title">Which pages go on the board?</Dialog.Title>
          <p id={described} className="chalk-board-dialog-body">
            {source.fileName} has {source.pageCount} pages. Add up to {BOARD_PAGE_CAP} at a time, so the board stays quick for everyone. You can add more later.
          </p>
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

export type BoardFileFlowProps = {
  readonly file: File;
  readonly engine: WhiteboardEngineHandle;
  readonly importFile: BoardFileImport;
  readonly toast: (toast: BoardToast) => void;
  readonly sheet: boolean;
  readonly container: RefObject<HTMLElement | null>;
  readonly pen: BoardPen;
  /** What the busy chip shows; null while the person picks pages. */
  readonly onProgress: (progress: BoardFileProgress | null) => void;
  /** The file is placed, refused, failed or cancelled. Never called after the flow unmounts, which cancels it. */
  readonly onDone: () => void;
};

/** Takes one picked file onto the Board. A new file remounts it, which cancels the old one. */
export function BoardFileFlow(props: BoardFileFlowProps) {
  const latest = useRef(props);
  latest.current = props;
  const active = useRef<AbortController | null>(null);
  const [picking, setPicking] = useState<BoardFileSource | null>(null);

  const place = async (source: BoardFileSource, range: PageRange, signal: AbortSignal) => {
    const { engine, pen, onProgress } = latest.current;
    const total = range.to - range.from + 1;
    onProgress({ fileName: source.fileName, done: 0, total });
    await placePages(engine, source, range, signal, (done) => onProgress({ fileName: source.fileName, done, total }));
    if (signal.aborted) return;
    const color = pagePenColor(pen.color, pen.surface, pen.theme);
    if (color !== pen.color) pen.setColor(color);
    latest.current.toast({ type: "success", message: `Added ${pagesLabel(range)} of ${source.fileName}${color !== pen.color ? ". Your pen is red so it shows on the pages" : ""}` });
  };

  /** Runs one step; it ends the flow unless the step left the picker open. */
  const step = async (signal: AbortSignal, work: () => Promise<"picking" | void>) => {
    try {
      if ((await work()) === "picking") return;
    } catch (error) {
      if (signal.aborted) return;
      console.warn("Board file import failed.", { operation: "importFile", error });
      latest.current.toast({ type: "error", duration: 8000, message: `Could not add ${latest.current.file.name} to the board. Try again.` });
    }
    if (!signal.aborted) latest.current.onDone();
  };

  const { file } = props;
  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    void step(controller.signal, async () => {
      const prepared = await latest.current.importFile.prepare(file, controller.signal);
      if (controller.signal.aborted) return;
      if ("refusal" in prepared) return latest.current.toast({ type: "error", duration: 8000, message: prepared.refusal });
      if (placesWhole(prepared.pageCount)) return place(prepared, { from: 1, to: prepared.pageCount }, controller.signal);
      latest.current.onProgress(null);
      setPicking(prepared);
      return "picking";
    });
    return () => controller.abort();
  }, [file]);

  if (!picking) return null;
  const pick = (range: PageRange) => {
    setPicking(null);
    const signal = active.current?.signal;
    if (signal) void step(signal, () => place(picking, range, signal));
  };
  const cancel = () => {
    setPicking(null);
    latest.current.onDone();
  };
  return <PagePicker source={picking} sheet={props.sheet} container={props.container} onPick={pick} onCancel={cancel} />;
}

/** Takes every placed file page off the board in one step, which Undo brings back. */
export function removeBoardPages(engine: WhiteboardEngineHandle): number {
  const { api, excalidraw } = engine;
  let removed = 0;
  const elements = api.getSceneElementsIncludingDeleted().map((element) => {
    if (element.isDeleted || !element.customData?.chalkPage) return element;
    removed += 1;
    return excalidraw.newElementWith(element, { isDeleted: true });
  });
  if (removed) api.updateScene({ elements, captureUpdate: excalidraw.CaptureUpdateAction.IMMEDIATELY });
  return removed;
}
