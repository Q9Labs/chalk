import { boardDocument } from "@q9labsai/chalk-client";
import type { Participant } from "../participant-grid/ParticipantGrid";
import { documentItemId, screenShareItemId, WHITEBOARD_ITEM_ID, type StageDocument, type StageItem } from "./stage-items";

// Apart from stage-items, which the class video's renderer bundles through `headless` and so must not load the client.

/** The Board is one Stage item: a file on it shows in place of the blank board, and removing the file brings the drawing back. */
export function buildStageItems(participants: readonly Participant[], whiteboardOpen: boolean, documents: readonly StageDocument[] = []): StageItem[] {
  const items: StageItem[] = participants.map((participant) => ({ kind: "participant", id: participant.id, participant }));
  for (const participant of participants) {
    if (participant.isScreenSharing) {
      items.push({ kind: "screen-share", id: screenShareItemId(participant.id), participant });
    }
  }
  const document = boardDocument(documents);
  if (document) items.push({ kind: "document", id: documentItemId(document.documentId), document });
  else if (whiteboardOpen) items.push({ kind: "whiteboard", id: WHITEBOARD_ITEM_ID });
  return items;
}
