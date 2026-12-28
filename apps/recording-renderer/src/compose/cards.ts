import { field, integerField, objectValue } from "../validation.js";
import type { CardMoment } from "./live-moments.js";

export type CardBlock =
  | { readonly type: "text"; readonly text: string; readonly tone: "default" | "muted" | "heading" }
  | { readonly type: "list"; readonly numbered: boolean; readonly items: readonly string[] }
  | { readonly type: "code"; readonly code: string }
  | { readonly type: "timer"; readonly endsAtMs: number; readonly label?: string }
  | { readonly type: "image"; readonly alt: string }
  | { readonly type: "choices"; readonly label?: string; readonly options: readonly string[] }
  | { readonly type: "short_text"; readonly label: string; readonly placeholder?: string }
  | { readonly type: "rating"; readonly label: string; readonly scale: number; readonly lowLabel?: string; readonly highLabel?: string };

/** A card an AI agent showed to everyone. Answers are private, so no Recording has them. */
export interface AgentCard {
  readonly senderId: string;
  readonly closed: boolean;
  readonly title?: string;
  readonly blocks: readonly CardBlock[];
  readonly actions: readonly { readonly label: string; readonly primary: boolean }[];
}

/** A card as it looks at one moment: its countdowns are text. */
export interface SceneCard {
  readonly senderId: string;
  readonly closed: boolean;
  readonly title?: string;
  readonly blocks: readonly (Exclude<CardBlock, { readonly type: "timer" }> | { readonly type: "timer"; readonly text: string })[];
  readonly actions: AgentCard["actions"];
}

const LABEL = "recording agent card";
const MAXIMUM_BLOCKS = 64;
const MAXIMUM_TEXT = 16_384;
/** Long enough to see that the card closed before it leaves. */
const CLOSED_CARD_MS = 2_000;

export function parseCard(value: unknown, senderId: string, startedAtMs: number): AgentCard {
  const card = objectValue(value, LABEL);
  return {
    senderId,
    closed: field(card, "state") === "closed",
    ...optional("title", optionalText(card, "title")),
    blocks: items(card, "blocks").flatMap((block) => parseBlock(objectValue(block, LABEL), startedAtMs) ?? []),
    actions: items(card, "actions").map((action) => {
      const entry = objectValue(action, LABEL);
      return { label: text(entry, "label"), primary: field(entry, "style") === "primary" };
    }),
  };
}

type BlockReader = (block: object, startedAtMs: number) => CardBlock;

const TONES = new Set<unknown>(["muted", "heading"]);

const BLOCKS: ReadonlyMap<unknown, BlockReader> = new Map<unknown, BlockReader>([
  ["text", (block) => ({ type: "text", text: text(block, "text"), tone: TONES.has(field(block, "tone")) ? (field(block, "tone") as "muted" | "heading") : "default" })],
  ["list", (block) => ({ type: "list", numbered: field(block, "style") === "number", items: items(block, "items").map((item) => String(item)) })],
  ["code", (block) => ({ type: "code", code: text(block, "code") })],
  ["timer", timerBlock],
  ["image", (block) => ({ type: "image", alt: text(block, "alt") })],
  ["choices", (block) => ({ type: "choices", ...optional("label", optionalText(block, "label")), options: items(block, "options").map((option) => text(objectValue(option, LABEL), "label")) })],
  ["short_text", (block) => ({ type: "short_text", label: text(block, "label"), ...optional("placeholder", optionalText(block, "placeholder")) })],
  ["rating", ratingBlock],
]);

/** A block of a type this version does not know is left out, and the rest of the card still shows. */
function parseBlock(block: object, startedAtMs: number): CardBlock | undefined {
  return BLOCKS.get(field(block, "type"))?.(block, startedAtMs);
}

function timerBlock(block: object, startedAtMs: number): CardBlock {
  const endsAtMs = Date.parse(text(block, "ends_at")) - startedAtMs;
  if (!Number.isFinite(endsAtMs)) throw new TypeError(`${LABEL} has an invalid countdown`);
  return { type: "timer", endsAtMs, ...optional("label", optionalText(block, "label")) };
}

function ratingBlock(block: object): CardBlock {
  const scale = integerField(block, "scale", 1, 10, LABEL);
  return { type: "rating", label: text(block, "label"), scale, ...optional("lowLabel", optionalText(block, "low_label")), ...optional("highLabel", optionalText(block, "high_label")) };
}

function optional<Key extends string>(key: Key, value: string | undefined): { readonly [Name in Key]?: string } {
  return value === undefined ? {} : ({ [key]: value } as { readonly [Name in Key]?: string });
}

function items(value: object, key: string): readonly unknown[] {
  const candidate = field(value, key);
  if (candidate === undefined) return [];
  if (!Array.isArray(candidate) || candidate.length > MAXIMUM_BLOCKS) throw new TypeError(`${LABEL} ${key} are invalid`);
  return candidate;
}

function text(value: object, key: string): string {
  const candidate = field(value, key);
  if (typeof candidate !== "string" || candidate.length > MAXIMUM_TEXT) throw new TypeError(`${LABEL} ${key} is invalid`);
  return candidate;
}

function optionalText(value: object, key: string): string | undefined {
  const candidate = field(value, key);
  return candidate === undefined || candidate === null || candidate === "" ? undefined : text(value, key);
}

/** One card's look between two of its moments. */
interface CardStretch {
  readonly fromMs: number;
  readonly untilMs: number;
  readonly openedAtMs: number;
  readonly card: AgentCard;
}

export interface CardSchedule {
  /** Every time a card appears, changes, counts down a second or leaves. */
  readonly changeTimes: readonly number[];
  /** The newest card on screen. The times asked for must only move forward. */
  readonly at: (elapsedMs: number) => SceneCard | undefined;
}

export function createCardSchedule(moments: readonly CardMoment[], durationMs: number): CardSchedule {
  const stretches = cardStretches(moments, durationMs);
  const changeTimes = stretches.flatMap(({ fromMs, untilMs, card }) => [fromMs, untilMs, ...countdownTimes(card, fromMs, untilMs)]);
  let next = 0;
  let current: CardStretch[] = [];
  return {
    changeTimes,
    at(elapsedMs) {
      while (next < stretches.length && stretches[next]!.fromMs <= elapsedMs) current.push(stretches[next++]!);
      current = current.filter(({ untilMs }) => untilMs > elapsedMs);
      const newest = current.reduce<CardStretch | undefined>((best, stretch) => (best === undefined || stretch.openedAtMs >= best.openedAtMs ? stretch : best), undefined);
      return newest === undefined ? undefined : sceneCard(newest.card, elapsedMs);
    },
  };
}

function cardStretches(moments: readonly CardMoment[], durationMs: number): readonly CardStretch[] {
  const open = new Map<string, Omit<CardStretch, "untilMs">>();
  const stretches: CardStretch[] = [];
  const end = (cardId: string, atMs: number): void => {
    const stretch = open.get(cardId);
    if (stretch === undefined) return;
    open.delete(cardId);
    const untilMs = Math.min(atMs, stretch.card.closed ? stretch.fromMs + CLOSED_CARD_MS : durationMs);
    if (untilMs > stretch.fromMs) stretches.push({ ...stretch, untilMs });
  };
  for (const { atMs, cardId, card } of moments) {
    const before = open.get(cardId);
    end(cardId, atMs);
    // A card already closed when the Recording first hears of it was never on screen in it.
    if (card === undefined || (card.closed && before === undefined)) continue;
    open.set(cardId, { fromMs: atMs, openedAtMs: before?.openedAtMs ?? atMs, card });
  }
  for (const cardId of [...open.keys()]) end(cardId, durationMs);
  return stretches.sort((left, right) => left.fromMs - right.fromMs);
}

function countdownTimes(card: AgentCard, fromMs: number, untilMs: number): readonly number[] {
  const times: number[] = [];
  for (const block of card.blocks) {
    if (block.type !== "timer") continue;
    const first = Math.max(0, Math.ceil((block.endsAtMs - untilMs) / 1_000));
    for (let atMs = block.endsAtMs - first * 1_000; atMs > fromMs; atMs -= 1_000) times.push(atMs);
  }
  return times;
}

function sceneCard(card: AgentCard, elapsedMs: number): SceneCard {
  return { ...card, blocks: card.blocks.map((block) => (block.type === "timer" ? { type: "timer", text: countdown(block.endsAtMs - elapsedMs, block.label) } : block)) };
}

/** The live card's own wording. */
function countdown(leftMs: number, label: string | undefined): string {
  const seconds = Math.max(0, Math.ceil(leftMs / 1_000));
  return `${label === undefined ? "" : `${label} `}${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
