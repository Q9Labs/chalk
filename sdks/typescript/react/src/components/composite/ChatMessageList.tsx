import type { ChatReactionInput } from "@q9labsai/chalk-client";
import React, { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { Button } from "@q9labsai/chalk-ui";
import type { ChatPanelSurfaceProps } from "./ChatPanel";
import { MessageBubble } from "./MessageBubble";
import { compareChatSequence, createChatScrollWork, groupChatMessages, isChatScrollAtBottom, markChatSequenceRead, othersReadThrough } from "./chat-panel-model";
import type { ChatMessage } from "./chat-types";

type ChatMessageListProps = Required<Pick<ChatPanelSurfaceProps, "messages" | "pendingMessages" | "readReceipts" | "participantNames" | "generatedAvatars" | "hasOlder" | "loadingOlder">> &
  Pick<
    ChatPanelSurfaceProps,
    | "localReadThroughSequence"
    | "onReact"
    | "onResolveAttachmentUrl"
    | "onOpenAttachmentOnStage"
    | "onMarkRead"
    | "onRetryMessage"
    | "onLoadOlder"
    | "localParticipantId"
    | "messageDisplayTime"
    | "autoScrollBehavior"
  > & { readonly onNotice: (notice: string | null) => void };

/** The scrolling messages. Each message re-renders only when its own row changes, so a new one costs the same in a long chat as in a short one. */
export const ChatMessageList = React.memo(function ChatMessageList({
  messages,
  pendingMessages,
  readReceipts,
  localReadThroughSequence = null,
  participantNames,
  onReact,
  onResolveAttachmentUrl,
  onOpenAttachmentOnStage,
  onMarkRead,
  onRetryMessage,
  onLoadOlder,
  hasOlder,
  loadingOlder,
  localParticipantId,
  generatedAvatars,
  messageDisplayTime,
  autoScrollBehavior,
  onNotice,
}: ChatMessageListProps): React.JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const isAtBottomRef = useRef(true);
  const lastMarkedSequenceRef = useRef<string | null>(localReadThroughSequence);
  const restoreScrollRef = useRef<{
    readonly height: number;
    readonly top: number;
    readonly firstMessageId: string | undefined;
  } | null>(null);
  const grouped = useMemo(() => groupChatMessages(messages), [messages]);
  const readThrough = useMemo(() => othersReadThrough(readReceipts, localParticipantId), [readReceipts, localParticipantId]);
  const latestSequence = messages.at(-1)?.sequence;
  const empty = messages.length === 0 && pendingMessages.length === 0;
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const restore = restoreScrollRef.current;
    if (restore) {
      if (messages[0]?.messageId !== restore.firstMessageId) {
        scroller.scrollTop = restore.top + scroller.scrollHeight - restore.height;
      }
      restoreScrollRef.current = null;
      isAtBottomRef.current = isChatScrollAtBottom(scroller);
      return;
    }
    if (!isAtBottomRef.current) return;
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: autoScrollBehavior ?? "auto" });
    if (latestSequence) markChatSequenceRead(latestSequence, lastMarkedSequenceRef, onMarkRead);
  }, [autoScrollBehavior, latestSequence, messages, onMarkRead, pendingMessages]);
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [dom] Keep the newest message in view when a photo loads, a reaction adds a row or the composer grows; disconnect with the list.
  useEffect(() => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (!scroller || !content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (isAtBottomRef.current) scroller.scrollTo({ top: scroller.scrollHeight, behavior: autoScrollBehavior ?? "auto" });
    });
    observer.observe(scroller);
    observer.observe(content);
    return () => observer.disconnect();
  }, [autoScrollBehavior, empty]);
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [transition] Advance the committed read-sequence watermark monotonically without letting an abandoned render suppress a receipt.
  useEffect(() => {
    if (!localReadThroughSequence) return;
    const previous = lastMarkedSequenceRef.current;
    if (!previous || compareChatSequence(localReadThroughSequence, previous) > 0) {
      lastMarkedSequenceRef.current = localReadThroughSequence;
    }
  }, [localReadThroughSequence]);
  const loadOlder = async () => {
    const scroller = scrollRef.current;
    if (scroller) restoreScrollRef.current = { height: scroller.scrollHeight, top: scroller.scrollTop, firstMessageId: messages[0]?.messageId };
    try {
      await onLoadOlder?.();
    } catch (cause) {
      restoreScrollRef.current = null;
      onNotice(cause instanceof Error ? cause.message : "Earlier messages could not be loaded.");
    }
  };
  const scrollWork = useMemo(
    () =>
      createChatScrollWork({
        getScroller: () => scrollRef.current,
        getLatestSequence: () => messages.at(-1)?.sequence ?? null,
        lastMarkedSequenceRef,
        onMarkRead,
        onAtBottomChange: (atBottom) => {
          isAtBottomRef.current = atBottom;
        },
      }),
    [messages, onMarkRead],
  );
  // ast-grep-ignore: chalk.forbid-sdk-use-effect-tsx -- [resource] Dispose queued scroll work when this list unmounts.
  useEffect(() => () => scrollWork.dispose(), [scrollWork]);
  return (
    <div ref={scrollRef} className="call-chat-messages" aria-label="Chat messages" aria-live="polite" onScroll={scrollWork.onScroll}>
      {hasOlder && onLoadOlder ? (
        <Button variant="ghost" size="sm" className="mx-auto mb-3 flex" disabled={loadingOlder} onClick={() => void loadOlder()}>
          {loadingOlder ? "Loading…" : "Load earlier messages"}
        </Button>
      ) : null}
      {empty ? (
        <div className="flex h-full flex-col items-center justify-center px-6 text-center">
          <h3 className="mb-1 font-medium">No messages yet</h3>
          <p className="max-w-[220px] text-sm text-balance text-[var(--chalk-app-text-muted)]">Messages are seen by everyone in the call.</p>
        </div>
      ) : (
        <div ref={contentRef}>
          {grouped.map((group) => (
            <div key={`${group.participantId}-${group.firstMessageId}`}>
              {group.messages.map((message, index) => {
                const isLocal = localParticipantId !== undefined && message.participantId === localParticipantId;
                return (
                  <ChatMessageRow
                    key={message.messageId}
                    message={message}
                    displayTime={messageDisplayTime?.(message)}
                    isLocal={isLocal}
                    read={isLocal && readThrough !== null && compareChatSequence(readThrough, message.sequence) >= 0}
                    isFirstInGroup={index === 0}
                    isLastInGroup={index === group.messages.length - 1}
                    generatedAvatars={generatedAvatars}
                    localParticipantId={localParticipantId}
                    participantNames={message.reactions?.length ? participantNames : undefined}
                    onReact={onReact}
                    onResolveAttachmentUrl={onResolveAttachmentUrl}
                    onOpenAttachmentOnStage={onOpenAttachmentOnStage}
                  />
                );
              })}
            </div>
          ))}
          {pendingMessages.map((pending) => (
            <div key={pending.clientMessageId} className={pending.status === "queued" ? "my-2 opacity-70" : "my-2"}>
              <MessageBubble
                content={pending.text}
                seed={pending.clientMessageId}
                avatarSeed={localParticipantId}
                senderName={localParticipantId ? (participantNames[localParticipantId] ?? "You") : "You"}
                timestamp={new Date().toISOString()}
                isLocal
                status={pending.status === "queued" ? "queued" : "pending"}
                attachments={pending.attachments}
                generatedAvatars={generatedAvatars}
                onResolveAttachmentUrl={onResolveAttachmentUrl}
              />
              {pending.status === "queued" ? <p className="mr-14 text-right text-xs text-[var(--chalk-app-text-muted)]">Waiting to send</p> : null}
              {pending.status === "failed" ? (
                <div className="mr-14 flex items-center justify-end gap-2 text-xs text-[var(--chalk-app-text-muted)]">
                  <span>{pending.error?.message || "Not sent"}</span>
                  {onRetryMessage ? (
                    <button type="button" className="font-medium text-[var(--chalk-app-control-active-line)] hover:underline" onClick={() => void onRetryMessage(pending.clientMessageId)}>
                      Retry
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

interface ChatMessageRowProps extends Pick<ChatPanelSurfaceProps, "localParticipantId" | "participantNames" | "generatedAvatars" | "onResolveAttachmentUrl" | "onOpenAttachmentOnStage"> {
  readonly message: ChatMessage;
  readonly displayTime?: string;
  readonly isLocal: boolean;
  readonly read: boolean;
  readonly isFirstInGroup: boolean;
  readonly isLastInGroup: boolean;
  readonly onReact?: (input: ChatReactionInput) => Promise<unknown>;
}

const ChatMessageRow = React.memo(function ChatMessageRow({ message, read, isFirstInGroup, onReact, ...bubble }: ChatMessageRowProps): React.JSX.Element {
  return (
    <div data-chat-sequence={message.sequence}>
      <MessageBubble
        {...bubble}
        content={message.text}
        seed={message.messageId}
        avatarSeed={message.participantId}
        senderName={message.displayName}
        timestamp={message.createdAt}
        isFirstInGroup={isFirstInGroup}
        showSender={isFirstInGroup}
        showTimestamp={isFirstInGroup}
        showAvatar
        status={read ? "read" : "sent"}
        reactions={message.reactions}
        onReact={onReact ? (emoji, on) => onReact({ messageId: message.messageId, emoji, on }) : undefined}
        attachments={message.attachments}
      />
    </div>
  );
});
