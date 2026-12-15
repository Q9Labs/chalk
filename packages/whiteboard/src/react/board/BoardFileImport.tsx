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

type BoardFiles = {
  /** The island's Add a file: pages onto the canvas when the board can hold images, else the host's own (the Stage). */
  readonly islandAddFile: (() => void) | undefined;
  /** The menu's Add a file, for people who can present but not draw. */
  readonly menuAddFile: (() => void) | undefined;
  readonly removePages: (() => void) | undefined;
  /** Whether the empty board's hint mentions files. */
  readonly offered: boolean;
  readonly adding: boolean;
  readonly chip: ReactNode;
  readonly ui: ReactNode;
};

/**
 * Add a file on the Board: the person picks a PDF, slides or an image, the host renders its pages, and they land on
 * the canvas as locked pages everyone can write over. A long file asks which pages first. Everything after the pick
 * lives in the file flow, which loads only then.
 */
export function useBoardFileImport({
  engine,
  importFile,
  uploads,
  canDraw,
  onAddFile,
  hasPages,
  undo,
  toast,
  sheet,
  container,
  pen,
}: {
  readonly engine: WhiteboardEngineHandle | null;
  readonly importFile: BoardFileImport | undefined;
  /** Whether the board can hold images; without it, pages can't go on the canvas. */
  readonly uploads: boolean;
  readonly canDraw: boolean;
  readonly onAddFile: (() => void) | undefined;
  readonly hasPages: boolean;
  readonly undo: () => void;
  readonly toast: (toast: BoardToast) => void;
  readonly sheet: boolean;
  readonly container: RefObject<HTMLElement | null>;
  readonly pen: BoardPen;
}): BoardFiles {
  const input = useRef<HTMLInputElement>(null);
  const [job, setJob] = useState<{ readonly file: File; readonly id: number } | null>(null);
  const [busy, setBusy] = useState<BoardFileProgress | null>(null);
  const done = useCallback(() => {
    setJob(null);
    setBusy(null);
  }, []);
  const choose = useCallback(() => input.current?.click(), []);
  const places = canDraw && uploads && engine ? importFile : undefined;
  const ui = places ? (
    <>
      <input
        ref={input}
        type="file"
        accept={places.accept}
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
          <BoardFileFlow key={job.id} file={job.file} engine={engine} importFile={places} toast={toast} sheet={sheet} container={container} pen={pen} onProgress={setBusy} onDone={done} />
        </Suspense>
      ) : null}
    </>
  ) : null;
  const islandAddFile = places ? choose : onAddFile;
  const removePages = () => {
    if (engine && removeBoardPages(engine)) toast({ message: "Removed the file pages", action: { label: "Undo", onClick: undo } });
  };
  return {
    islandAddFile,
    menuAddFile: canDraw ? undefined : onAddFile,
    removePages: canDraw && hasPages ? removePages : undefined,
    offered: islandAddFile !== undefined || onAddFile !== undefined,
    adding: busy !== null,
    chip: busy ? (
      <div className="chalk-board-chip" data-busy role="status">
        <span className="chalk-board-spinner" aria-hidden="true" />
        {busyLabel(busy)}
      </div>
    ) : null,
    ui,
  };
}

/** Takes every placed file page off the board in one step, which Undo brings back. */
function removeBoardPages(engine: WhiteboardEngineHandle): number {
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

function busyLabel(progress: BoardFileProgress): string {
  if (progress.total === null) return `Getting ${progress.fileName} ready`;
  return `Adding page ${Math.min(progress.total, progress.done + 1)} of ${progress.total}`;
}
