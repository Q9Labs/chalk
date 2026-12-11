import type { Dispatch, SetStateAction } from "react";

export interface SpaceViewControlBarActionOptions {
  readonly choosePresentFiles: () => Promise<void>;
  readonly setReactionPickerOpen: Dispatch<SetStateAction<boolean>>;
  readonly documents: readonly { readonly presenterId: string }[];
  readonly selfId: string | null;
}

/** Present opens the file picker straight away and closes the reaction tray; Present reads as active while this participant presents. */
export function spaceViewControlBarActions({ choosePresentFiles, setReactionPickerOpen, documents, selfId }: SpaceViewControlBarActionOptions) {
  return {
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
