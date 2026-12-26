import type { ChatAttachment, ChatReadReceipt, ChatSendInput, ChatUploadFile, ChatReactionInput, SpaceSnapshot } from "@q9labsai/chalk-client";
import React, { useMemo, useState } from "react";
import { useCan, useChat, useParticipants, usePresenting, useSelf, useSpaceClient } from "../../bindings/hooks";
import { cn } from "../../utils/cn";
import { Cancel01Icon } from "../../utils/icons";
import { CallCardStyles } from "../call-card/CallCardStyles";
import { ChatComposer } from "./ChatComposer";
import { ChatMessageList } from "./ChatMessageList";
import { uploadChatAttachment } from "./chat-file-upload";
import type { ChatMessage } from "./chat-types";

export type { ChatMessage } from "./chat-types";

export interface ChatPanelProps {
  readonly pickChatFiles?: () => Promise<readonly ChatUploadFile[]>;
  /** Files dropped on the call and retained by the parent until they are sent or removed. The key changes for each drop. */
  readonly droppedFiles?: { readonly key: number; readonly files: readonly ChatUploadFile[] };
  readonly onDroppedFilesChange?: (key: number, files: readonly ChatUploadFile[]) => void;
  readonly onRetryMessage?: (id: string) => Promise<void>;
  readonly onClose?: () => void;
  readonly disabled?: boolean;
  readonly placeholder?: string;
  readonly className?: string;
  readonly title?: string;
  readonly variant?: "sidebar" | "mobile";
  readonly generatedAvatars?: boolean;
}

export const ChatPanelPresentation = React.memo((props: ChatPanelSurfaceProps): React.JSX.Element => {
  return <ChatPanelSurface {...props} />;
});

export interface ChatPanelSurfaceProps extends ChatPanelProps {
  readonly messages: readonly ChatMessage[];
  readonly pendingMessages?: SpaceSnapshot["chat"]["pendingSends"];
  readonly readReceipts?: readonly ChatReadReceipt[];
  readonly localReadThroughSequence?: string | null;
  readonly participantNames?: Readonly<Record<string, string>>;
  readonly onReact?: (input: ChatReactionInput) => Promise<unknown>;
  readonly onSendMessage?: (input: Pick<ChatSendInput, "text" | "attachments">) => Promise<void>;
  readonly onUploadAttachment?: (file: ChatUploadFile) => Promise<ChatAttachment>;
  readonly onResolveAttachmentUrl?: (attachmentId: string) => Promise<string>;
  readonly onOpenAttachmentOnStage?: (attachment: ChatAttachment) => Promise<void>;
  readonly onMarkRead?: (throughSequence: string) => void | Promise<unknown>;
  readonly onLoadOlder?: () => Promise<void>;
  readonly hasOlder?: boolean;
  readonly loadingOlder?: boolean;
  readonly localParticipantId?: string;
  readonly error?: string | null;
  readonly messageDisplayTime?: (message: ChatMessage) => string;
  readonly autoScrollBehavior?: ScrollBehavior;
}

const NO_PENDING: NonNullable<ChatPanelSurfaceProps["pendingMessages"]> = [];
const NO_RECEIPTS: readonly ChatReadReceipt[] = [];
const NO_NAMES: Readonly<Record<string, string>> = {};

export const ChatPanelSurface = React.memo(
  ({
    messages,
    pendingMessages = NO_PENDING,
    readReceipts = NO_RECEIPTS,
    localReadThroughSequence = null,
    participantNames = NO_NAMES,
    onSendMessage,
    onReact,
    onUploadAttachment,
    pickChatFiles,
    droppedFiles,
    onDroppedFilesChange,
    onResolveAttachmentUrl,
    onOpenAttachmentOnStage,
    onMarkRead,
    onRetryMessage,
    onLoadOlder,
    hasOlder = false,
    loadingOlder = false,
    localParticipantId,
    onClose,
    disabled = false,
    placeholder = "Message everyone",
    title = "Chat",
    variant = "sidebar",
    generatedAvatars = true,
    error,
    messageDisplayTime,
    autoScrollBehavior,
    className,
  }: ChatPanelSurfaceProps) => {
    const [actionError, setActionError] = useState<string | null>(null);
    const notice = actionError || error;
    return (
      <div className={cn("relative flex h-full min-h-0 w-full flex-col overflow-hidden bg-transparent text-[var(--chalk-app-text)]", className)} role="complementary" aria-label="Chat panel">
        <CallCardStyles />
        {variant === "sidebar" ? (
          <header className=" flex items-center justify-between border-b border-[var(--chalk-app-line)] bg-[var(--chalk-app-panel)] px-5 py-(--space-4)">
            <h2 className="text-xl font-semibold tracking-[-0.025em] text-[var(--chalk-app-text)]">{title}</h2>
            {onClose ? (
              <button
                type="button"
                onClick={onClose}
                className="grid h-9 w-9 place-items-center rounded-full border border-[var(--chalk-app-line)] text-[var(--chalk-app-text-muted)] transition-colors hover:bg-[var(--chalk-app-control-hover)] hover:text-[var(--chalk-app-text)]"
                aria-label="Close chat"
              >
                <Cancel01Icon className="h-5 w-5" />
              </button>
            ) : null}
          </header>
        ) : null}

        <ChatMessageList
          messages={messages}
          pendingMessages={pendingMessages}
          readReceipts={readReceipts}
          localReadThroughSequence={localReadThroughSequence}
          participantNames={participantNames}
          onReact={onReact}
          onResolveAttachmentUrl={onResolveAttachmentUrl}
          onOpenAttachmentOnStage={onOpenAttachmentOnStage}
          onMarkRead={onMarkRead}
          onRetryMessage={onRetryMessage}
          onLoadOlder={onLoadOlder}
          hasOlder={hasOlder}
          loadingOlder={loadingOlder}
          localParticipantId={localParticipantId}
          generatedAvatars={generatedAvatars}
          messageDisplayTime={messageDisplayTime}
          autoScrollBehavior={autoScrollBehavior}
          onNotice={setActionError}
        />

        {notice ? (
          <p role="alert" className="mx-4 mb-2 rounded-lg bg-[var(--chalk-app-danger)]/10 px-3 py-2 text-sm text-[var(--chalk-app-danger)]">
            {notice}
          </p>
        ) : null}
        <ChatComposer
          onSendMessage={onSendMessage}
          onUploadAttachment={onUploadAttachment}
          pickChatFiles={pickChatFiles}
          droppedFiles={droppedFiles}
          onDroppedFilesChange={onDroppedFilesChange}
          disabled={disabled}
          placeholder={placeholder}
          onNotice={setActionError}
        />
      </div>
    );
  },
);

export const ChatPanel = React.memo((props: ChatPanelProps): React.JSX.Element => {
  const client = useSpaceClient();
  const canSendChat = useCan("sendChat");
  const chat = useChat();
  const presenting = usePresenting();
  const participants = useParticipants();
  const self = useSelf();
  const localParticipantId = self.participantId ?? "local";
  // The roster changes whenever anyone speaks or mutes; the names rarely do, so they keep one identity until a name changes.
  const nameEntries = JSON.stringify([...participants.roster.map((participant) => [participant.participantId, participant.displayName]), [localParticipantId, self.displayName ?? "You"]]);
  const participantNames = useMemo(() => Object.fromEntries(JSON.parse(nameEntries) as [string, string][]), [nameEntries]);
  // These read the client when they run, so they keep one identity and a new message never re-renders the others.
  const commands = useMemo(
    () => ({
      send: (input: Pick<ChatSendInput, "text" | "attachments">) => client.chat.send(input).then(() => undefined),
      upload: (file: ChatUploadFile) => uploadChatAttachment(file, client.chat.files),
      resolveUrl: async (attachmentId: string) => {
        const { messages, pendingSends } = client.getSnapshot().chat;
        const attachment = [...messages, ...pendingSends].flatMap((message) => message.attachments).find((candidate) => candidate.attachmentId === attachmentId);
        if (!attachment) throw new Error("The chat attachment is no longer available.");
        return client.chat.files.resolveUrl(attachment);
      },
      openOnStage: async (attachment: ChatAttachment) => {
        const result = await client.presenting.present(attachment.attachmentId);
        if (result.kind !== "accepted") throw new Error("The file could not be opened on stage.");
      },
      markRead: (sequence: string) => {
        const message = client.getSnapshot().chat.messages.find((candidate) => candidate.sequence === sequence);
        return message ? client.chat.markRead(message.messageId) : undefined;
      },
      loadOlder: () => client.chat.loadOlder().then(() => undefined),
    }),
    [client],
  );
  return (
    <ChatPanelSurface
      {...props}
      disabled={props.disabled || !canSendChat}
      messages={chat.messages}
      onReact={canSendChat ? chat.react : undefined}
      pendingMessages={chat.pendingSends}
      readReceipts={chat.readReceipts}
      participantNames={participantNames}
      localParticipantId={localParticipantId}
      hasOlder={chat.pagination.hasOlder}
      onSendMessage={canSendChat ? commands.send : undefined}
      onUploadAttachment={canSendChat ? commands.upload : undefined}
      onResolveAttachmentUrl={commands.resolveUrl}
      onOpenAttachmentOnStage={presenting.available ? commands.openOnStage : undefined}
      onMarkRead={commands.markRead}
      onLoadOlder={commands.loadOlder}
      error={chat.lastError?.message ?? null}
    />
  );
});

ChatPanel.displayName = "ChatPanel";
