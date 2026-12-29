import { EPISODE_ID, momentAt, ORIGIN_AUTHORITY_ID, PEOPLE, RECORDING_ID } from "./scenario.js";

/** A card's countdown is saved as a date, so the fixture's Recording needs one to start at. */
export const FIXTURE_STARTED_AT_MS = Date.UTC(2026, 11, 27, 10, 47);

const TEACHER = PEOPLE[1];
const CARD_SENDER = PEOPLE[2];
const INK = "#e5484d";
const UNITS = 65_535;

interface MomentWire {
  readonly atMs: number;
  readonly kind: string;
  readonly [field: string]: unknown;
}

/** Writing on the tall page, a laser over the screen and that page, a pointer on the whiteboard, and a card with a countdown. */
export function liveMoments(durationMs: number, tallPageAssetId: string): Buffer {
  const at = (fraction: number): number => momentAt(durationMs, fraction);
  const moments: MomentWire[] = [
    { atMs: 0, kind: "checkpoint" },
    { atMs: 0, kind: "page_marks", pageAssetId: tallPageAssetId, presenterId: TEACHER.id, paused: false, marks: [] },
    // Written by a newer Chalk than this renderer.
    { atMs: 0, kind: "not_drawn_yet" },
    ...handwriting(tallPageAssetId, at(0.78), at(0.02) / 4),
    ...card(at(0.62), at(0.7)),
    ...pointer({ surface: "screen", sharerId: TEACHER.id }, at(0.25), at(0.3), (turn) => [UNITS * (0.5 + 0.25 * Math.cos(turn)), UNITS * (0.5 + 0.25 * Math.sin(turn))]),
    ...pointer({ surface: "whiteboard" }, at(0.52), at(0.56), (turn) => [430 + 260 * Math.cos(turn), 170 + 90 * Math.sin(turn)]),
    ...pointer({ surface: "page", pageAssetId: tallPageAssetId }, at(0.81), at(0.85), (turn) => [UNITS * (0.4 + 0.2 * Math.cos(turn)), UNITS * (0.24 + 0.03 * Math.sin(turn))]),
  ].sort((left, right) => left.atMs - right.atMs);
  return Buffer.from(JSON.stringify({ version: 1, recordingId: RECORDING_ID, episodeId: EPISODE_ID, originAuthorityId: ORIGIN_AUTHORITY_ID, captureEpoch: 1, moments }));
}

function handwriting(pageAssetId: string, fromMs: number, stepMs: number): readonly MomentWire[] {
  const stroke = (from: number, to: number, y: number) => ({ kind: "pen", points: Array.from({ length: 40 }, (_, index) => ({ x: Math.round(UNITS * (from + ((to - from) * index) / 39)), y: Math.round(UNITS * (y + 0.006 * Math.sin(index))) })) });
  const shapes = [stroke(0.55, 0.75, 0.16), stroke(0.55, 0.85, 0.22), { kind: "circle", from_point: { x: 5_000, y: 18_000 }, to_point: { x: 30_000, y: 21_500 } }, { kind: "text", at: { x: 40_000, y: 25_000 }, note: false, text: "check this one" }];
  return shapes.map((shape, index): MomentWire => {
    const atMs = Math.round(fromMs + index * stepMs);
    const mark = {
      draft: { mark_id: `00000000-0000-4000-8000-0000000003${10 + index}`, lifetime: "keep", color: INK, width: 220, shape },
      author: { participant_id: TEACHER.id, display_name: TEACHER.name, color: INK },
      created_revision: index + 1,
      committed_at_ms: atMs,
      expires_at_ms: null,
    };
    return { atMs, kind: "page_change", pageAssetId, presenterId: TEACHER.id, change: { kind: "upsert", mark } };
  });
}

function card(openedAtMs: number, closedAtMs: number): readonly MomentWire[] {
  const content = {
    card_id: "quick-check",
    title: "Quick check",
    blocks: [
      { type: "text", text: "What is 2/5 + 3/10?" },
      { type: "choices", id: "answer", multiple: false, required: true, options: ["5/15", "7/10", "1/2"].map((label) => ({ id: label, label })) },
      { type: "timer", ends_at: new Date(FIXTURE_STARTED_AT_MS + closedAtMs).toISOString(), label: "Time left" },
      { type: "from_a_newer_chalk" },
    ],
    actions: [{ id: "send", label: "Send answer", style: "primary" }],
  };
  const moment = (atMs: number, state: "open" | "closed"): MomentWire => ({ atMs, kind: "card", cardId: "quick-check", senderId: CARD_SENDER.id, card: { ...content, state } });
  return [moment(openedAtMs, "open"), moment(closedAtMs, "closed")];
}

function pointer(surface: object, fromMs: number, untilMs: number, place: (turn: number) => readonly [number, number]): readonly MomentWire[] {
  const moments: MomentWire[] = [];
  for (let batchMs = fromMs; batchMs < untilMs; batchMs += 2_000) {
    const samples: (readonly [number, number, number])[] = [];
    for (let atMs = batchMs; atMs < Math.min(untilMs, batchMs + 2_000); atMs += 34) samples.push([atMs, ...place(((atMs - fromMs) / 2_500) * Math.PI * 2)]);
    moments.push({ atMs: batchMs, kind: "pointer", ...surface, participantId: TEACHER.id, name: TEACHER.name, color: INK, samples });
  }
  return moments;
}
