/** A lesson too big to read whole: line after line down the board, then a second column far to the right. */
const LESSON = ["1/2 means one of two equal parts", "2/4 is the same amount as 1/2", "To add, make the bottoms match", "1/2 + 1/4 = 2/4 + 1/4 = 3/4", "Now you try: 1/3 + 1/6", "Same bottom number is 6", "2/6 + 1/6 = 3/6", "3/6 is the same as 1/2"];
export const LAST_WHITEBOARD_REVISION = 2 + LESSON.length;

/** A small Excalidraw scene, then the same scene with three more elements and the lesson written after it, one line per revision. */
export function whiteboardState(revision: 1 | 2): Buffer {
  const base = { angle: 0, strokeColor: "#1e1e1e", strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [], frameId: null, boundElements: null, updated: 1, link: null, locked: false, backgroundColor: "transparent", fillStyle: "solid", roundness: null };
  const text = (id: string, index: string, x: number, y: number, value: string, fontSize: number) => ({
    id,
    index,
    payload: { ...base, x, y, width: value.length * fontSize * 0.55, height: fontSize * 1.25, seed: 7, text: value, originalText: value, fontSize, fontFamily: 5, textAlign: "left", verticalAlign: "top", containerId: null, autoResize: true, lineHeight: 1.25 },
    type: "text",
  });
  const elements = [
    // token-ratchet-ignore: fixture ink is a wire-format color, not a UI theme color.
    { id: "box-1", index: "a0", type: "rectangle", payload: { ...base, x: 40, y: 80, width: 320, height: 180, backgroundColor: "#a5d8ff", fillStyle: "hachure", roundness: { type: 3 }, seed: 1 } },
    text("title", "a1", 40, 10, "Q3 onboarding flow", 36),
    text("box-1-label", "a2", 70, 150, "Sign up", 28),
    {
      id: "arrow-1",
      index: "a3",
      type: "arrow",
      payload: {
        ...base,
        x: 370,
        y: 170,
        width: 180,
        height: 0,
        seed: 3,
        points: [
          [0, 0],
          [180, 0],
        ],
        lastCommittedPoint: null,
        startBinding: null,
        endBinding: null,
        startArrowhead: null,
        endArrowhead: "arrow",
        elbowed: false,
      },
    },
    // token-ratchet-ignore: fixture ink is a wire-format color, not a UI theme color.
    { id: "box-2", index: "a4", type: "ellipse", payload: { ...base, x: 560, y: 80, width: 260, height: 180, backgroundColor: "#ffc9c9", seed: 4 } },
    text("box-2-label", "a5", 610, 150, "First call", 28),
    ...(revision === 2
      ? // token-ratchet-ignore: fixture ink is a wire-format color, not a UI theme color.
        [{ id: "note", index: "a6", type: "diamond", payload: { ...base, x: 300, y: 330, width: 260, height: 160, backgroundColor: "#b2f2bb", fillStyle: "cross-hatch", seed: 5 } }, text("note-label", "a7", 345, 395, "Invite team?", 24), text("emoji", "a8", 600, 400, "Ship it 🚀", 28)]
      : []),
  ];
  const wire = (element: (typeof elements)[number], version: number) => ({ id: element.id, type: element.type, version, version_nonce: version, index: element.index, is_deleted: false, payload: element.payload });
  const state = { schemaVersion: "recording_whiteboard_state.v1", sceneId: "scene-1", revision, appState: {}, elements: elements.map((element) => wire(element, revision)) };
  if (revision === 1) return Buffer.from(JSON.stringify(state));
  const updates = LESSON.map((line, index) => ({ revision: 3 + index, elements: [wire(text(`lesson-${index}`, `b${index}`, index < 5 ? 60 : 2_600, 640 + (index % 5) * 260, line, 28), 1)] }));
  return Buffer.from(JSON.stringify({ schemaVersion: "recording_whiteboard_history.v1", initial: state, updates }));
}
