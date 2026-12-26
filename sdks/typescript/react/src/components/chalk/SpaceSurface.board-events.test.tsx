// @vitest-environment jsdom
import type { ChalkWhiteboardSummary, ChalkWhiteboardV1Transport } from "@q9labsai/chalk-client";
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createPreviewClient, createSnapshot } from "../../test-support/preview-client";
import type { WhiteboardViewProps } from "../whiteboard-view/WhiteboardView";
import { Chalk } from "./Chalk";

// The canvas needs a real browser. Like the real Board, this one listens again whenever `subscribe` changes.
vi.mock("../board/Board", () => ({
  Board: ({ board }: { readonly board: WhiteboardViewProps }) => {
    const subscribe = board.collab?.subscribe;
    useEffect(() => subscribe?.(() => undefined), [subscribe]);
    return <p>board is open</p>;
  },
}));

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const drawn = (revision: number): ChalkWhiteboardSummary => ({ status: "ready", sceneId: "scene", revision: String(revision), presenting: true, presenterId: null, error: null }) as ChalkWhiteboardSummary;

function openBoard() {
  let publish: (summary: ChalkWhiteboardSummary) => void = () => undefined;
  const subscribe = vi.fn(() => () => undefined);
  const transport = {
    subscribe,
    subscribeSummary: (listener: typeof publish) => {
      publish = listener;
      return () => undefined;
    },
    startSceneSubscription: async () => publish(drawn(0)),
    stopSceneSubscription: () => undefined,
    files: {},
  } as unknown as ChalkWhiteboardV1Transport;
  const base = createSnapshot();
  const client = createPreviewClient({
    ...base,
    connection: { ...base.connection, status: "live" },
    self: { ...base.self, participantId: "participant" },
    whiteboard: { ...base.whiteboard, open: true, engine: { ...base.whiteboard.engine, status: "ready", presenting: true } },
  });
  return { client: { ...client, whiteboard: { transport: () => transport } }, subscribe, draw: (revision: number) => publish(drawn(revision)) };
}

// A listener that joins after the last snapshot makes the client download the whole board, so one new listener for each
// stroke is one whole board for each stroke, for everyone in the call.
it("keeps one board listener while people draw", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { client, subscribe, draw } = openBoard();
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<Chalk client={client} spaceName="Design review" />));
  await vi.waitFor(async () => {
    await act(async () => undefined);
    expect(document.body.textContent).toContain("board is open");
  });
  const listening = subscribe.mock.calls.length;

  for (let revision = 1; revision <= 20; revision += 1) act(() => draw(revision));

  expect(listening).toBeGreaterThan(0);
  expect(subscribe.mock.calls.length - listening).toBe(0);
  await act(async () => root.unmount());
});
