import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { WhiteboardEngineHandle } from "../WhiteboardCanvas";
import { isBoardPage, type BoardFileImport, type BoardFileProgress, type BoardPen } from "./board-pages";
import type { BoardFileFlowProps } from "./board-file-flow";
import type { BoardToast } from "./board-toasts";

/** Shown when the file flow's code can't load, such as after a deploy or on a dropped connection. */
function FlowUnavailable({ toast, onDone }: BoardFileFlowProps) {
  useEffect(() => {
    toast({ type: "error", duration: 8000, message: "Could not open the file. Reload the page and try again." });
    onDone();
  }, [toast, onDone]);
  return null;
}

const BoardFileFlow = lazy(() =>
  import("./board-file-flow").then(
    (flow) => ({ default: flow.BoardFileFlow }),
    (error: unknown) => {
      console.warn("Board file flow failed to load.", { operation: "importFile", error });
      return { default: FlowUnavailable };
    },
  ),
);

/**
 * Add a file on the Board: the person picks a PDF, slides or an image, the host renders its pages, and they land on
 * the canvas as locked pages everyone can write over. A long file asks which pages first. Everything after the pick
 * lives in the file flow, which loads only then.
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
  readonly pen: BoardPen;
}): { readonly choose: (() => void) | undefined; readonly busy: BoardFileProgress | null; readonly ui: ReactNode } {
  const input = useRef<HTMLInputElement>(null);
  const [job, setJob] = useState<{ readonly file: File; readonly id: number } | null>(null);
  const [busy, setBusy] = useState<BoardFileProgress | null>(null);
  const done = useCallback(() => {
    setJob(null);
    setBusy(null);
  }, []);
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
          if (!file) return;
          setBusy({ fileName: file.name, done: 0, total: null });
          setJob((current) => ({ file, id: (current?.id ?? 0) + 1 }));
        }}
      />
      {job && engine ? (
        <Suspense fallback={null}>
          <BoardFileFlow key={job.id} file={job.file} engine={engine} importFile={importFile} toast={toast} sheet={sheet} container={container} pen={pen} onProgress={setBusy} onDone={done} />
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

export function busyLabel(progress: BoardFileProgress): string {
  if (progress.total === null) return `Getting ${progress.fileName} ready`;
  return `Adding page ${Math.min(progress.total, progress.done + 1)} of ${progress.total}`;
}
