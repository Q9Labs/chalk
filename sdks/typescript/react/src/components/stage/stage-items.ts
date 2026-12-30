import type { PresentingView } from "@q9labsai/chalk-client";
import type { Participant } from "../participant-grid/ParticipantGrid";

export type StageLayout = "grid" | "focus";

export const WHITEBOARD_ITEM_ID = "whiteboard";

export const screenShareItemId = (participantId: string): string => `screen-share:${participantId}`;

/** Facts the stage needs about one presented Document. */
export type StageDocument = {
  readonly documentId: string;
  readonly presenterId: string;
  readonly page: number;
  readonly zoom: number;
  readonly view?: PresentingView | null;
  readonly startedAtMs: number;
  readonly fileName?: string;
  readonly status?: "preparing" | "ready" | "failed";
  readonly pageCount?: number;
};

/** Everything on the stage is an item: participants, one item per live screen share or Document, and the whiteboard when open. */
export type StageItem =
  | { readonly kind: "participant"; readonly id: string; readonly participant: Participant }
  | { readonly kind: "screen-share"; readonly id: string; readonly participant: Participant }
  | { readonly kind: "whiteboard"; readonly id: typeof WHITEBOARD_ITEM_ID }
  | { readonly kind: "document"; readonly id: string; readonly document: StageDocument };

/** Shared-content items: everything on the Stage that is not a person. */
export type ContentItem = Extract<StageItem, { readonly kind: "screen-share" | "whiteboard" | "document" }>;

export const documentItemId = (documentId: string): string => `document:${documentId}`;

/** The file on the Board: the one most recently put there. */
export function boardDocument(documents: readonly StageDocument[]): StageDocument | undefined {
  let newest: StageDocument | undefined;
  for (const document of documents) if (!newest || document.startedAtMs >= newest.startedAtMs) newest = document;
  return newest;
}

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

/** The items drawn on the Board surface: the blank board and a file on it. */
export function isBoardItem(item: StageItem): boolean {
  return item.kind === "whiteboard" || item.kind === "document";
}

export function isContentItem(item: StageItem): boolean {
  return item.kind !== "participant";
}

function isOwnDeviceSeat(item: StageItem): boolean {
  return item.kind === "participant" && item.participant.isOwnDevice === true;
}

/** Keeps surviving items in their previous order and appends newcomers, so tiles do not reshuffle. */
export function stabilizeOrder(previousIds: readonly string[], items: readonly StageItem[]): StageItem[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const ordered: StageItem[] = [];
  const placed = new Set<string>();
  for (const id of previousIds) {
    const item = byId.get(id);
    if (!item || placed.has(id)) continue;
    ordered.push(item);
    placed.add(id);
  }
  for (const item of items) {
    if (placed.has(item.id)) continue;
    ordered.push(item);
    placed.add(item.id);
  }
  return [...ordered.filter((item) => !isOwnDeviceSeat(item)), ...ordered.filter(isOwnDeviceSeat)];
}

export interface PrimaryContext {
  readonly layout: StageLayout;
  readonly pinnedId: string | null;
  readonly lastSpeakerId: string | null;
  /** Monotonic first-seen order per item id; larger is newer. */
  readonly seenAt: ReadonlyMap<string, number>;
}

function newestMediaContent(items: readonly StageItem[], seenAt: ReadonlyMap<string, number>): StageItem | undefined {
  let newest: StageItem | undefined;
  let newestSeen = -Infinity;
  for (const item of items) {
    if (item.kind !== "screen-share" && item.kind !== "document") continue;
    const seen = seenAt.get(item.id) ?? -Infinity;
    if (!newest || seen > newestSeen) {
      newest = item;
      newestSeen = seen;
    }
  }
  return newest;
}

function participantWhere(items: readonly StageItem[], predicate: (participant: Participant) => boolean): StageItem | undefined {
  return items.find((item) => item.kind === "participant" && predicate(item.participant));
}

/** A pin wins; otherwise the newest live share or Document, board, then active speaker leads Spotlight. */
export function choosePrimary(items: readonly StageItem[], context: PrimaryContext): StageItem | null {
  const eligible = items.filter((item) => !isOwnDeviceSeat(item));
  if (eligible.length === 0) return null;
  const pinned = context.pinnedId ? eligible.find((item) => item.id === context.pinnedId) : undefined;
  if (pinned) return pinned;
  const content = newestMediaContent(eligible, context.seenAt) ?? eligible.find((item) => item.kind === "whiteboard");
  if (content) return content;
  // Someone reconnecting is not in the call right now, so they never lead the stage unless pinned or nobody else is there.
  const present = (participant: Participant) => participant.isReconnecting !== true;
  return (
    participantWhere(eligible, (participant) => present(participant) && participant.isActiveSpeaker === true) ??
    participantWhere(eligible, (participant) => present(participant) && participant.isSpeaking === true) ??
    (context.lastSpeakerId ? eligible.find((item) => item.kind === "participant" && item.id === context.lastSpeakerId && present(item.participant)) : undefined) ??
    participantWhere(eligible, (participant) => present(participant) && !participant.isLocal) ??
    participantWhere(eligible, () => true) ??
    eligible[0] ??
    null
  );
}

/** Who is speaking now: the active speaker before anyone else speaking. */
export function speakingParticipantId(items: readonly StageItem[], accept: (participant: Participant) => boolean = () => true): string | undefined {
  return (participantWhere(items, (participant) => !participant.isOwnDevice && accept(participant) && participant.isActiveSpeaker === true) ?? participantWhere(items, (participant) => !participant.isOwnDevice && accept(participant) && participant.isSpeaking === true))?.id;
}

/** The remote person whose face leads the floating column: whoever is speaking now, else the last remote speaker. */
export function floatingSpeakerId(items: readonly StageItem[], lastRemoteSpeakerId: string | null): string | null {
  const previous = items.some((item) => item.id === lastRemoteSpeakerId && isOwnDeviceSeat(item)) ? null : lastRemoteSpeakerId;
  return speakingParticipantId(items, (participant) => !participant.isLocal) ?? previous;
}

/** Grid order: pinned item first, everything else in stable order. */
export function gridOrder(items: readonly StageItem[], pinnedId: string | null): StageItem[] {
  if (!pinnedId) return stabilizeOrder([], items);
  const pinned = items.find((item) => item.id === pinnedId && !isOwnDeviceSeat(item));
  return stabilizeOrder([], pinned ? [pinned, ...items.filter((item) => item.id !== pinnedId)] : items);
}
