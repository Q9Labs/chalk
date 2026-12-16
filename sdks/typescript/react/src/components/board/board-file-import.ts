import type { PresentingFormatId, SpaceClient } from "@q9labsai/chalk-client";
import type { BoardFileImport } from "@q9labsai/chalk-whiteboard/react";
import { presentableAccept, splitPresentingFiles } from "../stage/presenting-files";

/**
 * The Board's file import on top of Presenting. The file is checked here, before any upload; the upload and page
 * polling load only when someone picks a file, so they stay out of the Board's first load.
 */
export function presentingBoardFileImport(client: SpaceClient, formats: readonly PresentingFormatId[], options: { readonly now?: () => number } = {}): BoardFileImport {
  return {
    accept: presentableAccept(formats),
    prepare: async (file, signal) => {
      // The Stage's own split, which the call already loads, says whether the file could go on the Stage and why not.
      const { stageFile, failures } = splitPresentingFiles([file], { formats, chatEnabled: false });
      return (await import("./board-file-source")).prepareBoardFile(client, file, stageFile ? null : (failures[0]?.reason ?? "unsupported"), signal, options.now ?? Date.now);
    },
  };
}
