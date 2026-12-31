import type { Dispatch, SetStateAction } from "react";
import { boardDocument } from "@q9labsai/chalk-client";
import { documentItemId, type StageDocument } from "../stage/stage-items";

export interface SpaceViewControlBarActionOptions {
  readonly choosePresentFiles: () => Promise<void>;
  readonly setReactionPickerOpen: Dispatch<SetStateAction<boolean>>;
  readonly documents: readonly StageDocument[];
  readonly selfId: string | null;
  /** Brings a Stage item to the front. */
  readonly showItem: (itemId: string) => void;
  readonly toggleBoard?: () => void;
  readonly whiteboardOpen?: boolean;
  /** The dock's buttons: the Board opens for people with the whiteboard button, the file picker for people with the presenting one. */
  readonly buttons: readonly string[];
}

/**
 * Present opens the file picker straight away and closes the reaction tray; Present reads as active while this participant presents.
 * The Board button brings a file on the Board to the front, and reads as active while the blank board or a file is up.
 */
export function spaceViewControlBarActions({ choosePresentFiles, setReactionPickerOpen, documents, selfId, buttons, showItem, toggleBoard, whiteboardOpen }: SpaceViewControlBarActionOptions) {
  const file = boardDocument(documents);
  return {
    onToggleWhiteboard: boardButtonAction({ showFile: file ? () => showItem(documentItemId(file.documentId)) : undefined, toggleBoard, canDraw: buttons.includes("whiteboard"), choosePresentFiles: buttons.includes("presenting") ? () => void choosePresentFiles() : undefined }),
    isWhiteboardOpen: whiteboardOpen === true || documents.length > 0,
    onPresent: () => {
      setReactionPickerOpen(false);
      void choosePresentFiles();
    },
    isPresenting: documents.some((document) => document.presenterId === selfId),
    onOpenReactions: () => setReactionPickerOpen((current) => !current),
  };
}

export interface BoardButtonOptions {
  /** The file on the Board, if any; the Board button brings it to the front. */
  readonly showFile?: () => void;
  readonly toggleBoard?: () => void;
  readonly canDraw: boolean;
  readonly choosePresentFiles?: () => void;
}

/**
 * The Board button: a file already on the Board comes to the front; otherwise it opens the blank board for people who may draw,
 * and the file picker for people who may present but not draw, so a drawing restriction never takes away their file.
 */
export function boardButtonAction({ showFile, toggleBoard, canDraw, choosePresentFiles }: BoardButtonOptions): (() => void) | undefined {
  return showFile ?? (canDraw && toggleBoard ? toggleBoard : choosePresentFiles);
}
