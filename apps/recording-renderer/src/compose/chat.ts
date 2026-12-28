import type { RecordingPresentationTimelineV1 } from "@q9labsai/recording-presentation";

export interface SceneMessage {
  readonly name: string;
  readonly text: string;
  /** About to leave, so it is drawn fainter. */
  readonly leaving: boolean;
}

export interface ChatSchedule {
  readonly changeTimes: readonly number[];
  /** The messages on screen, oldest first. The times asked for must only move forward. */
  readonly at: (elapsedMs: number) => readonly SceneMessage[];
}

const MESSAGE_MS = 6_000;
const LEAVING_MS = 1_000;
const MOST_MESSAGES = 3;

/** Messages sent during the Recording. What was already in the chat when it began stays out. */
export function createChatSchedule(timeline: RecordingPresentationTimelineV1): ChatSchedule {
  const messages = timeline.events.flatMap((event) => {
    if (event.kind !== "chat_message_added") return [];
    const { displayName, text, attachments } = event.message;
    const said = text.trim() || attachments.map(({ fileName }) => fileName).join(", ");
    return said === "" ? [] : [{ atMs: event.atMs, name: displayName, text: said }];
  });
  let next = 0;
  return {
    changeTimes: messages.flatMap(({ atMs }) => [atMs, atMs + MESSAGE_MS - LEAVING_MS, atMs + MESSAGE_MS]),
    at(elapsedMs) {
      while (next < messages.length && messages[next]!.atMs <= elapsedMs) next += 1;
      return messages
        .slice(Math.max(0, next - MOST_MESSAGES), next)
        .filter(({ atMs }) => elapsedMs < atMs + MESSAGE_MS)
        .map(({ atMs, name, text }) => ({ name, text, leaving: elapsedMs >= atMs + MESSAGE_MS - LEAVING_MS }));
    },
  };
}
