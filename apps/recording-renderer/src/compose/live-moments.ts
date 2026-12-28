import type { ScreenAnnotationMark } from "@q9labsai/chalk-client";
import { exactKeys, field, integerField, literalField, objectValue, patternedStringField, stringField } from "../validation.js";
import { parseMark } from "./annotation-mark.js";
import { ACTIVE_MARKS_V1, parseChange } from "./annotation-sidecar.js";
import type { InkLayer } from "./annotation-timeline.js";
import { parseCard, type AgentCard } from "./cards.js";

/** What people did in the call that no other recorded file holds: writing on a presented page, pointing, and AI cards. */
export interface LiveMoments {
  /** The writing on each presented page, by page asset. */
  readonly pageInk: ReadonlyMap<string, readonly InkLayer[]>;
  readonly cards: readonly CardMoment[];
  readonly pointers: readonly PointerTrack[];
}

export interface CardMoment {
  readonly atMs: number;
  readonly cardId: string;
  /** Absent once the card is taken back. */
  readonly card?: AgentCard;
}

export type PointerSurface = { readonly kind: "page"; readonly pageAssetId: string } | { readonly kind: "screen"; readonly sharerId: string } | { readonly kind: "whiteboard" };

export interface PointerSample {
  readonly atMs: number;
  /** 0 to 65,535 across a page or screen; the board's own units on the whiteboard. */
  readonly x: number;
  readonly y: number;
}

/** One person's pointer on one surface, in time order. */
export interface PointerTrack {
  readonly surface: PointerSurface;
  readonly participantId: string;
  readonly name: string;
  readonly color: string;
  readonly samples: readonly PointerSample[];
}

export interface LiveMomentsBinding {
  readonly recordingId: string;
  readonly episodeId: string;
  readonly originAuthorityId: string;
  readonly captureEpoch: number;
  /** When the Recording began, to place a card's countdown on its clock. */
  readonly startedAtMs: number;
}

export const NO_LIVE_MOMENTS: LiveMoments = { pageInk: new Map(), cards: [], pointers: [] };

const LABEL = "recording live moments";
const MAXIMUM_MOMENTS = 400_000;
const MAXIMUM_SAMPLES = 1_000;
const COLOR = /^#[0-9a-f]{6}$/i;

/**
 * A class's video matters more than any one moment in it, so a moment this
 * version cannot read is reported and left out. An unknown kind is expected:
 * it is what a newer Chalk saves before this renderer learns to draw it.
 */
export function parseLiveMoments(value: unknown, binding: LiveMomentsBinding, skipped: (reason: string) => void): LiveMoments {
  const root = objectValue(value, LABEL);
  exactKeys(root, ["version", "recordingId", "episodeId", "originAuthorityId", "captureEpoch", "moments"], LABEL);
  const expected = { version: 1, recordingId: binding.recordingId, episodeId: binding.episodeId, originAuthorityId: binding.originAuthorityId, captureEpoch: binding.captureEpoch };
  for (const [key, wanted] of Object.entries(expected)) literalField(root, key, wanted, `${LABEL} have a mismatched ${key}`);
  const moments = field(root, "moments");
  if (!Array.isArray(moments) || moments.length > MAXIMUM_MOMENTS) throw new TypeError(`${LABEL} are invalid`);
  const reader = createReader(binding.startedAtMs);
  for (const moment of moments as readonly unknown[]) {
    try {
      if (!reader.read(moment)) skipped("unknown kind");
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      skipped(error.message);
    }
  }
  return reader.result();
}

interface OpenPage {
  readonly sharerId: string;
  readonly initial: InkLayer["initial"];
  readonly changes: InkLayer["changes"][number][];
}

function createReader(startedAtMs: number) {
  const pageInk = new Map<string, InkLayer[]>();
  const openPages = new Map<string, OpenPage>();
  const cards: CardMoment[] = [];
  const openCards = new Set<string>();
  const pointers = new Map<string, PointerTrack & { readonly samples: PointerSample[] }>();
  let latestMs = 0;

  const closePage = (pageAssetId: string, closedAtMs: number): void => {
    const page = openPages.get(pageAssetId);
    if (page === undefined) return;
    openPages.delete(pageAssetId);
    const layers = pageInk.get(pageAssetId) ?? [];
    layers.push({ ...page, closedAtMs });
    pageInk.set(pageAssetId, layers);
  };
  const putCard = (moment: CardMoment): void => {
    cards.push(moment);
    if (moment.card === undefined) openCards.delete(moment.cardId);
    else openCards.add(moment.cardId);
  };

  const kinds = new Map<string, (moment: object, atMs: number) => void>([
    [
      // Everything live is written again after this, as it is when a capture starts over.
      "checkpoint",
      (_moment, atMs) => {
        for (const pageAssetId of [...openPages.keys()]) closePage(pageAssetId, atMs);
        for (const cardId of openCards) putCard({ atMs, cardId });
      },
    ],
    [
      "page_marks",
      (moment, atMs) => {
        const pageAssetId = stringField(moment, "pageAssetId", LABEL, 512);
        const marks = field(moment, "marks");
        if (!Array.isArray(marks) || marks.length > ACTIVE_MARKS_V1) throw new TypeError(`${LABEL} page marks are invalid`);
        const page: OpenPage = { sharerId: stringField(moment, "presenterId", LABEL, 64), initial: { atMs, paused: flag(moment, "paused"), marks: marks.map((mark): ScreenAnnotationMark => parseMark(mark)) }, changes: [] };
        closePage(pageAssetId, atMs);
        openPages.set(pageAssetId, page);
      },
    ],
    [
      "page_change",
      (moment, atMs) => {
        const pageAssetId = stringField(moment, "pageAssetId", LABEL, 512);
        const change = parseChange(field(moment, "change"));
        const page = openPages.get(pageAssetId) ?? { sharerId: stringField(moment, "presenterId", LABEL, 64), initial: { atMs, paused: false, marks: [] }, changes: [] };
        openPages.set(pageAssetId, page);
        page.changes.push({ atMs, change });
      },
    ],
    [
      "card",
      (moment, atMs) => {
        const cardId = stringField(moment, "cardId", LABEL, 512);
        const card = field(moment, "card");
        putCard({ atMs, cardId, ...(card === null ? {} : { card: parseCard(card, stringField(moment, "senderId", LABEL, 64), startedAtMs) }) });
      },
    ],
    [
      "pointer",
      (moment) => {
        const surface = parseSurface(moment);
        const participantId = stringField(moment, "participantId", LABEL, 64);
        const samples = parseSamples(field(moment, "samples"));
        const key = JSON.stringify([surface, participantId]);
        const track = pointers.get(key) ?? { surface, participantId, name: stringField(moment, "name", LABEL, 256), color: patternedStringField(moment, "color", COLOR, LABEL, 7), samples: [] };
        pointers.set(key, track);
        track.samples.push(...samples);
      },
    ],
  ]);

  return {
    /** Whether this version knows the moment's kind. */
    read(value: unknown): boolean {
      const moment = objectValue(value, LABEL);
      const read = kinds.get(stringField(moment, "kind", LABEL, 64));
      const atMs = integerField(moment, "atMs", 0, Number.MAX_SAFE_INTEGER, LABEL);
      if (atMs < latestMs) throw new TypeError(`${LABEL} are out of order`);
      latestMs = atMs;
      read?.(moment, atMs);
      return read !== undefined;
    },
    result(): LiveMoments {
      for (const pageAssetId of [...openPages.keys()]) closePage(pageAssetId, Number.POSITIVE_INFINITY);
      // Two saved batches can overlap by a sample when a person's connection moves to another server.
      for (const track of pointers.values()) track.samples.sort((left, right) => left.atMs - right.atMs);
      return { pageInk, cards, pointers: [...pointers.values()] };
    },
  };
}

function parseSurface(moment: object): PointerSurface {
  const surface = stringField(moment, "surface", LABEL, 32);
  if (surface === "page") return { kind: "page", pageAssetId: stringField(moment, "pageAssetId", LABEL, 512) };
  if (surface === "screen") return { kind: "screen", sharerId: stringField(moment, "sharerId", LABEL, 64) };
  if (surface === "whiteboard") return { kind: "whiteboard" };
  throw new TypeError(`${LABEL} have an unknown pointer surface`);
}

function parseSamples(value: unknown): readonly PointerSample[] {
  if (!Array.isArray(value) || value.length > MAXIMUM_SAMPLES) throw new TypeError(`${LABEL} pointer samples are invalid`);
  return value.map((sample: unknown): PointerSample => {
    if (!Array.isArray(sample) || sample.length !== 3 || !sample.every((part) => typeof part === "number" && Number.isFinite(part))) throw new TypeError(`${LABEL} have an invalid pointer sample`);
    const [atMs, x, y] = sample as [number, number, number];
    return { atMs, x, y };
  });
}

function flag(value: object, key: string): boolean {
  const candidate = field(value, key);
  if (typeof candidate !== "boolean") throw new TypeError(`${LABEL} ${key} is invalid`);
  return candidate;
}
