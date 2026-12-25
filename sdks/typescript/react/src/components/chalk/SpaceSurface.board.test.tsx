// @vitest-environment jsdom
import { ChalkWhiteboardV1Client } from "@q9labsai/chalk-client";
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createPreviewClient, createSnapshot } from "../../test-support/preview-client";
import type { WhiteboardViewProps } from "../whiteboard-view/WhiteboardView";
import { Chalk } from "./Chalk";

const SCENE = "22222222-2222-4222-8222-222222222222";
const boardEvents: string[] = [];

// Stands in for the canvas, which jsdom can't draw. It subscribes the way the Board does, again whenever `subscribe` changes.
vi.mock("../space-view/SpaceView", () => ({
  SpaceView: ({ whiteboard }: { readonly whiteboard?: { readonly props: Pick<WhiteboardViewProps, "collab"> } }) => {
    const subscribe = whiteboard?.props.collab?.subscribe;
    useEffect(() => subscribe?.((event) => boardEvents.push(event.type)), [subscribe]);
    return <p>{whiteboard ? "Board open" : "Board closed"}</p>;
  },
}));

afterEach(() => document.body.replaceChildren());

it("does not download the board again when somebody draws or the call re-renders", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const sent: { type: string; request_id?: string }[] = [];
  let socket: { onopen: ((event: object) => void) | null; onmessage: ((event: { data: unknown }) => void) | null } | undefined;
  const transport = new ChalkWhiteboardV1Client({
    url: "wss://sync.test/v1/whiteboard",
    token: async () => "token",
    webSocket: { connect: () => (socket = { onopen: null, onmessage: null, onclose: null, onerror: null, send: (data: unknown) => sent.push(JSON.parse(String(data))), close: () => {} } as never) },
    files: { getDownloadUrl: async () => ({ downloadUrl: "https://files.test/download", expiresAt: "2100-01-01T00:00:00.000Z" }) },
    watchdog: false,
  });
  const base = createSnapshot();
  const preview = createPreviewClient({ ...base, connection: { ...base.connection, status: "live" }, self: { ...base.self, participantId: "11111111-1111-4111-8111-111111111111" }, whiteboard: { ...base.whiteboard, engine: { ...base.whiteboard.engine, status: "ready", sceneId: SCENE, presenting: true } } });
  const client = Object.assign(preview, { whiteboard: { ...preview.whiteboard, transport: () => transport } });
  const receive = (frame: object) =>
    act(async () => {
      socket!.onmessage?.({ data: JSON.stringify(frame) });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  const requests = () => sent.filter((frame) => frame.type === "request_snapshot");

  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<Chalk client={client} spaceName="Design review" />));
  await vi.waitFor(() => expect(socket).toBeDefined());
  await act(async () => socket!.onopen?.({}));
  await receive({ type: "welcome", protocol: "whiteboard-v1", participant_id: "11111111-1111-4111-8111-111111111111", participant_generation: 1, capabilities: ["drawWhiteboard"], participant_capabilities: ["drawWhiteboard"], scene_id: SCENE, revision: "0", can_draw: true, presenting: true, presenter_id: null });
  await receive({ type: "snapshot_page", request_id: requests()[0]!.request_id, scene_id: SCENE, revision: "0", page: 0, page_count: 1, elements: [], app_state: null });
  await vi.waitFor(() => expect(document.body.textContent).toContain("Board open"));
  boardEvents.length = 0;

  const element = { id: "stroke", type: "freedraw", version_nonce: 1, index: "a0", is_deleted: false, payload: {} };
  for (const revision of [1, 2, 3]) {
    await receive({ type: "update", operation_id: `remote-operation-${revision}`, scene_id: SCENE, revision: String(revision), elements: [{ ...element, version: revision }] });
    act(() => preview.updateSnapshot((current) => ({ ...current, whiteboard: { ...current.whiteboard, engine: { ...current.whiteboard.engine, revision: String(revision) } } })));
  }

  expect(requests()).toHaveLength(1);
  expect(boardEvents).toEqual(["update", "update", "update"]);
  await act(async () => root.unmount());
});
