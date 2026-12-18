import { expect, it } from "vitest";
import { DocumentAnnotationReplica } from "./document-replica";
import { DocumentAnnotationSession } from "./document-session";
import type { DocumentAnnotationState } from "./index";

const documentId = "018f2f65-2a77-7a44-8e9a-5b0b6f8d4c21";
const pageOne = { document_id: documentId, page: 1 };
const pageTwo = { document_id: documentId, page: 2 };

function pageState(page: number): DocumentAnnotationState {
  return {
    layer: { layer_id: `018f2f65-2a77-5a44-8e9a-5b0b6f8d4c2${page}`, document_id: documentId, page, sharer_id: documentId, frame: { width: 1275, height: 1650 } },
    fence: 1,
    revision: 1,
    paused: false,
    marks: [],
    access: { draw_policy: "everyone", default_color: "#ff00ff", can_draw: true, can_moderate: false, can_manage_policy: false, requests: [] },
  };
}

function liveReplica() {
  const outbound: unknown[] = [];
  const replica = new DocumentAnnotationReplica((frame) => {
    outbound.push(JSON.parse(frame));
    return true;
  });
  replica.enterLive(true);
  outbound.length = 0;
  return { replica, outbound };
}

it("watches one page, and names that page's layer in each command", async () => {
  const { replica, outbound } = liveReplica();
  replica.watch(pageOne);
  replica.watch(pageOne);
  expect(outbound).toEqual([{ type: "document_annotation_watch", target: pageOne }]);

  const state = pageState(1);
  replica.receive({ type: "document_annotation_state", target: pageOne, state, server_at_ms: Date.now() });
  expect(replica.getSnapshot()).toMatchObject({ status: "ready", state });

  const result = replica.dispatch({ layerId: state.layer.layer_id, fence: 1 }, { kind: "undo" });
  expect(outbound.at(-1)).toMatchObject({ type: "document_annotation_command", target: pageOne, layer_id: state.layer.layer_id, fence: 1, command: { kind: "undo" } });
  const sent = outbound.at(-1) as { operation_id: string };
  replica.receive({ type: "document_annotation_receipt", operation_id: sent.operation_id, result: { kind: "accepted", layer_id: state.layer.layer_id, revision: 2 } });
  expect(await result).toMatchObject({ kind: "accepted", revision: 2 });
});

it("ignores a late answer for the page before a turn", () => {
  const { replica, outbound } = liveReplica();
  replica.watch(pageOne);
  replica.watch(pageTwo);
  expect(outbound).toEqual([
    { type: "document_annotation_watch", target: pageOne },
    { type: "document_annotation_watch", target: pageTwo },
  ]);

  replica.receive({ type: "document_annotation_state", target: pageOne, state: pageState(1), server_at_ms: Date.now() });
  expect(replica.getSnapshot()).not.toMatchObject({ status: "ready" });

  replica.receive({ type: "document_annotation_state", target: pageTwo, state: pageState(2), server_at_ms: Date.now() });
  expect(replica.getSnapshot()).toMatchObject({ status: "ready", state: { layer: { page: 2 } } });
});

it("applies a withdrawal whatever page it names", () => {
  const { replica } = liveReplica();
  replica.watch(pageTwo);
  replica.receive({ type: "document_annotation_state", target: pageTwo, state: pageState(2), server_at_ms: Date.now() });
  replica.receive({ type: "document_annotation_state", target: pageOne, enabled: false, state: null, server_at_ms: Date.now() });
  expect(replica.getSnapshot()).toMatchObject({ status: "unavailable" });
});

it("watches the page of the latest open view, and a page turn elsewhere keeps that order", async () => {
  const { replica, outbound } = liveReplica();
  const session = new DocumentAnnotationSession({
    recordTransportDiagnostic: () => undefined,
    subscribePorts: (listener) => {
      listener({ sync: { documentAnnotation: replica } });
      return () => undefined;
    },
  });
  const stage = session.watch(pageOne);
  const overflow = session.watch(pageTwo);
  await Promise.resolve();
  expect(outbound).toEqual([{ type: "document_annotation_watch", target: pageTwo }]);

  // The Stage view turns its page while the later view stays open.
  stage.show({ document_id: documentId, page: 3 });
  await Promise.resolve();
  expect(outbound).toHaveLength(1);

  overflow.release();
  await Promise.resolve();
  expect(outbound.at(-1)).toEqual({ type: "document_annotation_watch", target: { document_id: documentId, page: 3 } });

  stage.release();
  await Promise.resolve();
  expect(outbound.at(-1)).toEqual({ type: "document_annotation_watch", target: null });
  session.dispose();
});
