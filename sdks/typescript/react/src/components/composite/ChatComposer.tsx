import { CHALK_CHAT_ATTACHMENT_LIMITS, CHALK_CHAT_ATTACHMENT_MIME_TYPES } from "@q9labsai/chalk-client";
import type { ChatAttachment, ChatUploadFile } from "@q9labsai/chalk-client";
import React, { useRef, useState } from "react";
import { Button } from "@q9labsai/chalk-ui";
import { Cancel01Icon } from "../../utils/icons";
import type { ChatPanelSurfaceProps } from "./ChatPanel";
import { chatSelectionNotice, keepRetainedFiles, stagePastedFiles, useAutoGrowTextarea, useChatDropRouting, useStagedFilePreviews } from "./chat-composer-effects";
import { describeChatUploadFile, prepareChatAttachmentBatch } from "./chat-upload-file";

interface ChatComposerProps extends Pick<ChatPanelSurfaceProps, "onSendMessage" | "onUploadAttachment" | "pickChatFiles" | "droppedFiles" | "onDroppedFilesChange"> {
  readonly disabled: boolean;
  readonly placeholder: string;
  readonly onNotice: (notice: string | null) => void;
}

/** The draft and its staged files. It holds its own state, so typing never re-renders the message list. */
export function ChatComposer({ onSendMessage, onUploadAttachment, pickChatFiles, droppedFiles, onDroppedFilesChange, disabled, placeholder, onNotice }: ChatComposerProps): React.JSX.Element {
  const [draft, setDraft] = useState("");
  const [stagedFiles, setStagedFiles] = useState<readonly ChatUploadFile[]>([]);
  const uploads = useRef(new Map<ChatUploadFile, Promise<{ readonly attachment: ChatAttachment } | { readonly error: string }>>());
  const [failedUploads, setFailedUploads] = useState<ReadonlySet<ChatUploadFile>>(new Set());
  const [uploading, setUploading] = useState<ReadonlySet<ChatUploadFile>>(new Set());
  const previews = useStagedFilePreviews(stagedFiles);
  const [sending, setSending] = useState(false);
  const [pickingFiles, setPickingFiles] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  useAutoGrowTextarea(textareaRef, draft);
  const startUpload = (file: ChatUploadFile) => {
    if (!onUploadAttachment) return undefined;
    setFailedUploads((current) => {
      const next = new Set(current);
      next.delete(file);
      return next;
    });
    setUploading((current) => new Set(current).add(file));
    const task: Promise<{ readonly attachment: ChatAttachment } | { readonly error: string }> = Promise.resolve()
      .then(() => onUploadAttachment(file))
      .then(
        (attachment) => ({ attachment }),
        (cause: unknown) => ({ error: cause instanceof Error ? cause.message : "Attachment could not be uploaded." }),
      )
      .then((result) => {
        if (uploads.current.get(file) !== task) return result;
        setUploading((current) => {
          const next = new Set(current);
          next.delete(file);
          return next;
        });
        if ("error" in result) {
          uploads.current.delete(file);
          setFailedUploads((current) => new Set(current).add(file));
          onNotice(result.error);
        }
        return result;
      });
    uploads.current.set(file, task);
    return task;
  };
  const removeFile = (file: ChatUploadFile) => {
    if (droppedFiles?.files.includes(file)) retainDrop(droppedFiles.files.filter((candidate) => candidate !== file));
    uploads.current.delete(file);
    setUploading((current) => {
      const next = new Set(current);
      next.delete(file);
      return next;
    });
    setFailedUploads((current) => {
      const next = new Set(current);
      next.delete(file);
      return next;
    });
    setStagedFiles((current) => current.filter((candidate) => candidate !== file));
  };
  const send = async () => {
    const text = draft.trim();
    if ((!text && stagedFiles.length === 0) || !onSendMessage || disabled || sending || pickingFiles) return;
    setSending(true);
    onNotice(null);
    try {
      const attachments: ChatAttachment[] = [];
      for (const file of stagedFiles) {
        const result = await (uploads.current.get(file) ?? startUpload(file));
        if (!result) throw new Error("This attachment is not ready. Remove it and attach it again.");
        if ("error" in result) throw new Error(result.error);
        attachments.push(result.attachment);
      }
      await onSendMessage({ text, attachments });
      retainDrop([]);
      setDraft("");
      setStagedFiles([]);
      uploads.current.clear();
      if (fileInputRef.current) fileInputRef.current.value = "";
    } catch (cause) {
      onNotice(cause instanceof Error ? cause.message : "Message could not be sent.");
    } finally {
      setSending(false);
    }
  };
  const selectFiles = (files: FileList | readonly ChatUploadFile[] | null, options: { readonly deferUploads?: boolean } = {}): readonly ChatUploadFile[] => {
    if (!files) return [];
    const incoming = [...files].filter((file) => !stagedFiles.includes(file));
    const batch = prepareChatAttachmentBatch(incoming, stagedFiles.length);
    if (batch.invalid) {
      onNotice(`${batch.invalid.fileName} is not a supported chat attachment.`);
      if (fileInputRef.current) fileInputRef.current.value = "";
      return [];
    }
    if (!options.deferUploads) for (const file of batch.accepted) startUpload(file);
    if (batch.accepted.length) setStagedFiles((current) => [...current, ...batch.accepted]);
    onNotice(chatSelectionNotice(batch));
    if (fileInputRef.current) fileInputRef.current.value = "";
    return batch.accepted;
  };
  const stageRetained = (files: readonly ChatUploadFile[]) => keepRetainedFiles(files, stagedFiles, selectFiles(files, { deferUploads: true }));
  const retainDrop = useChatDropRouting({ droppedFiles, onDroppedFilesChange, stageFiles: stageRetained });
  const chooseFiles = async () => {
    if (disabled || sending || pickingFiles) return;
    if (!pickChatFiles) {
      fileInputRef.current?.click();
      return;
    }
    setPickingFiles(true);
    onNotice(null);
    try {
      selectFiles(await pickChatFiles());
    } catch (cause) {
      onNotice(cause instanceof Error ? cause.message : "Could not read the selected files.");
    } finally {
      setPickingFiles(false);
    }
  };
  return (
    <>
      {stagedFiles.length > 0 ? (
        <div className="flex flex-wrap gap-2 border-t border-[var(--chalk-app-line)] px-4 pt-3" aria-label="Attachments">
          {stagedFiles.map((file, index) => (
            <div key={`${describeChatUploadFile(file).fileName}-${describeChatUploadFile(file).byteLength}-${index}`} className="call-staged-file">
              {previews.has(file) ? <img src={previews.get(file)} alt={`Preview of ${describeChatUploadFile(file).fileName}`} /> : null}
              <span>
                <b>{describeChatUploadFile(file).fileName}</b>
                <small>
                  {uploading.has(file) ? (
                    <span role="progressbar" aria-valuetext="Uploading" aria-label={`Uploading ${describeChatUploadFile(file).fileName}`}>
                      Uploading…
                    </span>
                  ) : failedUploads.has(file) ? (
                    "Upload failed · Send to retry"
                  ) : (
                    "Ready"
                  )}
                </small>
              </span>
              <button type="button" disabled={sending || pickingFiles} aria-label={`Remove ${describeChatUploadFile(file).fileName}`} onClick={() => removeFile(file)}>
                <Cancel01Icon className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      ) : null}
      <div className="call-composer">
        <div className="call-composer-field">
          {onUploadAttachment ? (
            <>
              {!pickChatFiles ? <input ref={fileInputRef} type="file" multiple tabIndex={-1} className="sr-only" aria-hidden="true" aria-label="Choose attachments" accept={CHALK_CHAT_ATTACHMENT_MIME_TYPES.join(",")} onChange={(event) => selectFiles(event.target.files)} /> : null}
              <Button type="button" variant="ghost" size="icon" className="call-attach-button" disabled={disabled || sending || pickingFiles || stagedFiles.length >= CHALK_CHAT_ATTACHMENT_LIMITS.maximumPerMessage} onClick={() => void chooseFiles()} aria-label="Attach files">
                <svg className="size-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M20.5 11.2l-8.4 8.4a5 5 0 0 1-7.1-7.1l8.4-8.4a3.3 3.3 0 0 1 4.7 4.7l-8.4 8.4a1.7 1.7 0 0 1-2.4-2.4l7.7-7.7" />
                </svg>
              </Button>
            </>
          ) : null}
          <textarea
            ref={textareaRef}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onPaste={(event) => stagePastedFiles(event, Boolean(onUploadAttachment), selectFiles)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey) return;
              event.preventDefault();
              void send();
            }}
            placeholder={placeholder}
            disabled={disabled || sending}
            aria-label="Message"
            className="call-message-input"
            rows={1}
          />
          <Button type="button" size="icon" className="call-send-button" disabled={(!draft.trim() && stagedFiles.length === 0) || disabled || sending || pickingFiles} onClick={() => void send()} aria-label="Send message">
            <svg className="size-[18px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 19V5M5 12l7-7 7 7" />
            </svg>
          </Button>
        </div>
      </div>
    </>
  );
}
