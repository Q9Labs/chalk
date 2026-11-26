import type { ChatUploadFile } from "@q9labsai/chalk-client";
import { useEffect, useState, type RefObject } from "react";

// ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [resource] Create object URLs for staged image files; revoke exactly those URLs when files change or the composer unmounts.
export function useStagedImagePreviews(stagedFiles: readonly ChatUploadFile[]): ReadonlyMap<ChatUploadFile, string> {
  const [previews, setPreviews] = useState<ReadonlyMap<ChatUploadFile, string>>(new Map());
  useEffect(() => {
    const urls = new Map(stagedFiles.flatMap((file) => (file instanceof File && file.type.startsWith("image/") ? [[file, URL.createObjectURL(file)] as const] : [])));
    setPreviews(urls);
    return () => {
      for (const url of urls.values()) URL.revokeObjectURL(url);
    };
  }, [stagedFiles]);
  return previews;
}

// ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [dom] Resize the mounted textarea to its measured scrollHeight when the draft changes.
export function useAutoGrowTextarea(textareaRef: RefObject<HTMLTextAreaElement | null>, draft: string): void {
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 120)}px`;
  }, [draft]);
}

// ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [transition] Route a committed window drop into the composer once; the changing key is the drop identity.
export function useDroppedFilesRouting({
  droppedFiles,
  onDroppedFilesConsumed,
  stageFiles,
}: {
  readonly droppedFiles?: { readonly key: number; readonly files: readonly ChatUploadFile[] };
  readonly onDroppedFilesConsumed?: (key: number) => void;
  readonly stageFiles: (files: readonly ChatUploadFile[]) => void;
}): void {
  useEffect(() => {
    if (droppedFiles) {
      stageFiles(droppedFiles.files);
      onDroppedFilesConsumed?.(droppedFiles.key);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- [subscription] The composer only re-stages uploads when the staged-file identity list changes, not on every render.
  }, [droppedFiles?.key]);
}
