// @vitest-environment jsdom
import type { ChalkWhiteboardSummary, ChalkWhiteboardV1Transport } from "@q9labsai/chalk-client";
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useWhiteboardSceneSubscription } from "./useWhiteboardSceneSubscription";

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const drawn = (revision: number): ChalkWhiteboardSummary => ({ status: "ready", sceneId: "scene", revision: String(revision), presenting: true, presenterId: null, error: null }) as ChalkWhiteboardSummary;

/** The connection to Sync, which counts every listener the board adds. */
function openConnection() {
  let publish: (summary: ChalkWhiteboardSummary) => void = () => undefined;
  let listeners = 0;
  const transport = {
    subscribe: () => {
      listeners += 1;
      return () => undefined;
    },
    subscribeSummary: (listener: typeof publish) => {
      publish = listener;
      return () => undefined;
    },
    startSceneSubscription: async () => publish(drawn(0)),
    stopSceneSubscription: () => undefined,
  } as unknown as ChalkWhiteboardV1Transport;
  return { transport, listeners: () => listeners, draw: (revision: number) => publish(drawn(revision)) };
}

/** Listens again whenever `subscribe` changes, as the board does. */
function ListeningBoard({ transport }: { readonly transport: ChalkWhiteboardV1Transport }) {
  const scene = useWhiteboardSceneSubscription(transport, true, "participant");
  const subscribe = scene.status === "ready" ? scene.subscribe : undefined;
  useEffect(() => subscribe?.(() => undefined), [subscribe]);
  return <p>{scene.status}</p>;
}

// A listener that joins after the last snapshot makes the client download the whole board, so one new listener for each
// stroke is one whole board for each stroke, for everyone in the call.
it("keeps one board listener while people draw", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { transport, listeners, draw } = openConnection();
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<ListeningBoard transport={transport} />));
  expect(document.body.textContent).toBe("ready");
  expect(listeners()).toBe(1);

  for (let revision = 1; revision <= 20; revision += 1) act(() => draw(revision));

  expect(listeners()).toBe(1);
  await act(async () => root.unmount());
});
