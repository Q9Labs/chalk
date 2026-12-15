import type { PresentingFormatId, SpaceClient } from "@q9labsai/chalk-client";
import type { BoardFileImport } from "@q9labsai/chalk-whiteboard/react";
import { presentableAccept } from "../stage/presenting-files";

/**
 * The Board's file import on top of Presenting. Checking, uploading and page polling load only when someone picks a
 * file, so they stay out of the Board's first load.
 */
export function presentingBoardFileImport(client: SpaceClient, formats: readonly PresentingFormatId[], options: { readonly now?: () => number } = {}): BoardFileImport {
  return {
    accept: presentableAccept(formats),
    prepare: async (file, signal) => (await import("./board-file-source")).prepareBoardFile(client, formats, file, signal, options.now ?? Date.now),
  };
}
