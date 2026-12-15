import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { WhiteboardEngineHandle } from "../WhiteboardCanvas";
import { BoardFileRefusal, isBoardPage, pagePenColor, placesWhole, type BoardFileImport, type BoardFileSource } from "./board-pages";
import type { PageRange } from "./board-page-layout";
import type { BoardToast } from "./board-toasts";
import type { BoardSurface, CallTheme, PenColor } from "./board-model";

const loadPages = () => import("./BoardFilePages");
const PagePicker = lazy(() => loadPages().then((pages) => ({ default: pages.PagePicker })));

type Progress = { readonly fileName: string; readonly done: number; readonly total: number | null };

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
      const pages = await loadPages();
      await pages.placePages(engine, source, range, signal, (done) => setBusy({ fileName: source.fileName, done, total }));
      if (signal.aborted) return;
      const color = pagePenColor(pen.color, pen.surface, pen.theme);
      if (color !== pen.color) pen.setColor(color);
      toast({ type: "success", message: `Added ${pages.pagesLabel(range)} of ${source.fileName}${color !== pen.color ? ". Your pen is red so it shows on the pages" : ""}` });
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
        void loadPages();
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
      {picking ? (
        <Suspense fallback={null}>
          <PagePicker source={picking} sheet={sheet} container={container} onPick={pick} onCancel={() => setPicking(null)} />
        </Suspense>
      ) : null}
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
