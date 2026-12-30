import type { DocumentAnnotationClient, DocumentAnnotationState, DocumentAnnotationTarget, ScreenAnnotationDraft, ScreenAnnotationMark, ScreenAnnotationSnapshot } from "@q9labsai/chalk-client";
import { registerAnnotationSession } from "../../../../sdks/typescript/client/src/screen-annotation";
import { webAnnotation } from "../lib/screen-annotation";
import { Live } from "./live";
import { DOCUMENT_ID, presentingSnapshot } from "./presenting";
import type { CallStateClient } from "./fixtures";

// token-ratchet-ignore: fixture ink is a wire-format color, not a UI theme color.
const tutor = { participant_id: "you", display_name: "Alex", color: "#1f7ad6" };
// token-ratchet-ignore: fixture ink is a wire-format color, not a UI theme color.
const RED = "#e23240";
// token-ratchet-ignore: fixture ink is a wire-format color, not a UI theme color.
const ORANGE = "#c15a10";
// token-ratchet-ignore: fixture ink is a wire-format color, not a UI theme color.
const BLUE = "#1f7ad6";
// token-ratchet-ignore: fixture ink is a wire-format color, not a UI theme color.
const GREEN = "#1f9d55";

const at = (x: number, y: number) => ({ x: Math.round(x * 65535), y: Math.round(y * 65535) });
const pen = (id: string, color: string, points: readonly (readonly [number, number])[], width = 220): ScreenAnnotationDraft => ({ mark_id: id, lifetime: "keep", color, width, shape: { kind: "pen", points: points.map(([x, y]) => at(x, y)) } });
const highlight = (id: string, color: string, from: readonly [number, number], to: readonly [number, number]): ScreenAnnotationDraft => ({
  mark_id: id,
  lifetime: "keep",
  color,
  width: 900,
  shape: { kind: "highlighter", points: [at(...from), at((from[0] + to[0]) / 2, (from[1] + to[1]) / 2), at(...to)] },
});

/** A loop around one point, drawn as a hand would: slightly open and tilted. */
function loop(cx: number, cy: number, rx: number, ry: number): (readonly [number, number])[] {
  return Array.from({ length: 26 }, (_, index) => {
    const angle = -0.4 + (index / 25) * Math.PI * 2.08;
    return [cx + Math.cos(angle) * rx, cy + Math.sin(angle) * ry * (1 + 0.04 * Math.sin(angle * 3))] as const;
  });
}

/** Page 3: handwritten "x = 5" on the first answer line, a highlight on the second problem and a loop around the third. Page 4: its own green loop, tick and sketched line. */
const PAGE_MARKS: Readonly<Record<number, readonly ScreenAnnotationDraft[]>> = {
  3: [
    highlight("hl-2", ORANGE, [0.178, 0.324], [0.342, 0.324]),
    pen("x-a", BLUE, [
      [0.312, 0.258],
      [0.336, 0.287],
    ]),
    pen("x-b", BLUE, [
      [0.337, 0.257],
      [0.311, 0.288],
    ]),
    pen("eq-a", BLUE, [
      [0.352, 0.266],
      [0.381, 0.265],
    ]),
    pen("eq-b", BLUE, [
      [0.353, 0.279],
      [0.382, 0.278],
    ]),
    pen("five", BLUE, [
      [0.425, 0.254],
      [0.401, 0.254],
      [0.398, 0.27],
      [0.414, 0.266],
      [0.426, 0.272],
      [0.427, 0.282],
      [0.415, 0.289],
      [0.398, 0.285],
    ]),
    pen("tick", BLUE, [
      [0.452, 0.27],
      [0.462, 0.284],
      [0.49, 0.25],
    ]),
    pen("loop-3", RED, loop(0.245, 0.425, 0.1, 0.028), 200),
  ],
  4: [
    pen("loop-4", GREEN, loop(0.235, 0.223, 0.085, 0.026), 200),
    pen(
      "tick-4",
      GREEN,
      [
        [0.3, 0.268],
        [0.316, 0.29],
        [0.352, 0.248],
      ],
      260,
    ),
    pen(
      "line-4",
      GREEN,
      [
        [0.19, 0.985],
        [0.32, 0.83],
      ],
      260,
    ),
  ],
};

function mark(draft: ScreenAnnotationDraft, revision: number): ScreenAnnotationMark {
  return { draft, author: tutor, created_revision: revision, committed_at_ms: Date.now() - 30_000, expires_at_ms: null };
}

function stateFor(page: number): DocumentAnnotationState {
  const marks = (PAGE_MARKS[page] ?? []).map((draft, index) => mark(draft, index + 1));
  return {
    layer: { layer_id: `00000000-0000-4000-8000-00000000000${page % 10}`, document_id: DOCUMENT_ID, page, sharer_id: tutor.participant_id, frame: { width: 850, height: 1100 } },
    revision: marks.length + 1,
    fence: 1,
    paused: false,
    access: { draw_policy: "everyone", default_color: tutor.color, can_draw: true, can_moderate: true, can_manage_policy: true, requests: [] },
    marks,
  };
}

/** A page-scoped annotation session: each page keeps its own ink, and turning the page swaps the layer. */
function documentAnnotations(): DocumentAnnotationClient {
  const listeners = new Set<() => void>();
  let snapshot: ScreenAnnotationSnapshot<DocumentAnnotationState> = { status: "ready", state: null, presence: [] };
  const show = (target: DocumentAnnotationTarget) => {
    snapshot = { status: "ready", state: stateFor(target.page), presence: [] };
    listeners.forEach((listener) => listener());
  };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    serverNowMs: Date.now,
    setPresence: () => undefined,
    dispatch: async () => ({ kind: "rejected", reason: "forbidden" }),
    watch(target) {
      show(target);
      return { show, release: () => undefined };
    },
  };
}

const prepare = (client: CallStateClient) => registerAnnotationSession(client, documentAnnotations() as never, documentAnnotations());

type PresenterMove = { readonly zoom?: number; readonly view?: { readonly x: number; readonly y: number } };

/** The presenter zooms or scrolls after the student joined: the student's Board follows. */
const presenterMoves = (move: PresenterMove) => (client: CallStateClient) => client.updateSnapshot((current) => ({ ...current, presenting: { ...current.presenting, documents: current.presenting.documents.map((document) => ({ ...document, ...move })) } }));

export function BoardFileState({ page = 3, presenter = "self", zoom, moveTo }: { readonly page?: number; readonly presenter?: "self" | "nora"; readonly zoom?: number; readonly moveTo?: PresenterMove }) {
  return <Live snapshot={presentingSnapshot({ presenter, page, zoom })} prepare={prepare} annotation={webAnnotation} step={moveTo ? presenterMoves(moveTo) : undefined} />;
}
