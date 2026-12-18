import { expect, it, vi } from "vitest";
import { DocumentAnnotationReplica } from "./document-replica";
import { DocumentAnnotationSession } from "./document-session";
import type { DocumentAnnotationState, ScreenAnnotationState } from "./index";
import { AnnotationReplica } from "./replica";
import { AnnotationSession } from "./session";

const id = "018f2f65-2a77-7a44-8e9a-5b0b6f8d4c21";
const page = { document_id: id, page: 1 };
const shared = {
  fence: 1,
  revision: 1,
  paused: false,
  marks: [],
  access: { draw_policy: "everyone", default_color: "#ff00ff", can_draw: true, can_moderate: false, can_manage_policy: false, requests: [] },
} as const;
const screenState: ScreenAnnotationState = { ...shared, layer: { layer_id: id, publication_id: "screen", sharer_id: id, frame: { width: 1280, height: 720 } } };
const documentState: DocumentAnnotationState = { ...shared, layer: { layer_id: id, ...page, sharer_id: id, frame: { width: 1275, height: 1650 } } };
const target = { layerId: id, fence: 1 };

/** A session of each surface over a live replica whose sent operation ids `last` names. */
async function sessions() {
  const recordTransportDiagnostic = vi.fn();
  const sent: { operation_id: string }[] = [];
  const send = (wire: string) => {
    sent.push(JSON.parse(wire));
    return true;
  };
  const last = () => sent.at(-1)?.operation_id ?? "";
  const screen = new AnnotationReplica(send);
  screen.enterLive(true);
  screen.receive({ type: "annotation_state", state: screenState, server_at_ms: Date.now() });
  const document = new DocumentAnnotationReplica(send);
  document.enterLive(true);
  const idle = { getSnapshot: () => ({ localTracks: [] }), subscribe: () => () => undefined };
  const screenSession = new AnnotationSession({
    recordTransportDiagnostic,
    subscribePorts: (listener) => {
      listener({ sync: { ...idle, annotation: screen }, media: idle } as unknown as Parameters<typeof listener>[0]);
      return () => undefined;
    },
  });
  const documentSession = new DocumentAnnotationSession({
    recordTransportDiagnostic,
    subscribePorts: (listener) => {
      listener({ sync: { documentAnnotation: document } });
      return () => undefined;
    },
  });
  documentSession.watch(page);
  await Promise.resolve();
  document.receive({ type: "document_annotation_state", target: page, state: documentState, server_at_ms: Date.now() });
  return { recordTransportDiagnostic, last, screen, document, screenSession, documentSession };
}

it("reports why Sync refused a command, with its kind and surface and nothing that was drawn", async () => {
  const { recordTransportDiagnostic, last, screen, document, screenSession, documentSession } = await sessions();

  const undo = screenSession.dispatch(target, { kind: "undo" });
  screen.receive({ type: "annotation_receipt", operation_id: last(), result: { kind: "rejected", reason: "rate_limited" } });
  expect(await undo).toEqual({ kind: "rejected", reason: "rate_limited" });

  const erase = documentSession.dispatch(target, { kind: "erase", mark_id: id });
  document.receive({ type: "document_annotation_receipt", operation_id: last(), result: { kind: "rejected", reason: "invalid_target" } });
  expect(await erase).toEqual({ kind: "rejected", reason: "invalid_target" });

  expect(recordTransportDiagnostic.mock.calls).toEqual([[{ event: "annotation_rejected", reject_reason: "rate_limited", command_kind: "undo", surface: "screen" }], [{ event: "annotation_rejected", reject_reason: "invalid_target", command_kind: "erase", surface: "document" }]]);
});

it("reports a command the client refused, could not deliver or threw on, and stays quiet for an accepted one", async () => {
  const { recordTransportDiagnostic, last, screen, screenSession } = await sessions();
  const accepted = screenSession.dispatch(target, { kind: "undo" });
  screen.receive({ type: "annotation_receipt", operation_id: last(), result: { kind: "accepted", layer_id: id, revision: 2 } });
  await accepted;
  expect(recordTransportDiagnostic).not.toHaveBeenCalled();

  await screenSession.dispatch({ layerId: id, fence: 9 }, { kind: "redo" });
  const cut = screenSession.dispatch(target, { kind: "undo" });
  screen.disconnected(true);
  await cut;
  await screenSession.dispatch(target, { kind: "undo" });
  vi.spyOn(screen, "dispatch").mockImplementation(() => {
    throw new Error("broken");
  });
  await expect(screenSession.dispatch(target, { kind: "undo" })).rejects.toThrow("broken");
  expect(recordTransportDiagnostic.mock.calls.map(([event]) => event.reject_reason)).toEqual(["stale_fence", "delivery_unknown", "unavailable", "error"]);
});
