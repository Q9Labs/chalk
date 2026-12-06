import type { components } from "../generated/screen-annotation-v1";
import { encodeDocumentAnnotationFrame } from "./codec";
import type { DocumentAnnotationState, DocumentAnnotationTarget, ScreenAnnotationClient, ScreenAnnotationCommand, ScreenAnnotationCursor, ScreenAnnotationDraft, ScreenAnnotationTarget } from "./index";
import { AnnotationReplica } from "./replica";

type Wire = components["schemas"];

/**
 * The Document frames of the annotation extension on one Sync connection. It reuses the screen replica's
 * receipts, retries, clock and presence handling, and only translates frames: the connection watches one
 * page, and each command names the page of the layer it was aimed at.
 */
export class DocumentAnnotationReplica implements ScreenAnnotationClient<DocumentAnnotationState> {
  readonly #replica: AnnotationReplica<DocumentAnnotationState>;
  #target: DocumentAnnotationTarget | null = null;

  constructor(send: (wire: string) => boolean) {
    this.#replica = new AnnotationReplica<DocumentAnnotationState>(send, {
      encode: (frame) => this.#encode(frame),
      stateRequest: () => encodeDocumentAnnotationFrame({ type: "document_annotation_watch", target: this.#target }),
    });
  }

  getSnapshot = () => this.#replica.getSnapshot();
  subscribe = (listener: () => void) => this.#replica.subscribe(listener);
  serverNowMs = () => this.#replica.serverNowMs();
  dispatch = (target: ScreenAnnotationTarget, command: ScreenAnnotationCommand) => this.#replica.dispatch(target, command);
  setPresence = (target: ScreenAnnotationTarget, cursor: ScreenAnnotationCursor | null, draft: ScreenAnnotationDraft | null) => this.#replica.setPresence(target, cursor, draft);

  watch(target: DocumentAnnotationTarget | null): void {
    if (sameTarget(this.#target, target)) return;
    this.#target = target;
    this.#replica.requestState();
  }

  enterLive(negotiated: boolean): void {
    this.#replica.enterLive(negotiated);
  }

  disconnected(terminal = false): void {
    this.#replica.disconnected(terminal);
  }

  receive(frame: Wire["DocumentServerFrame"]): void {
    switch (frame.type) {
      case "document_annotation_state":
        // A quick page turn can cross an answer for the page before. A withdrawal applies to every page.
        if (frame.enabled !== false && !sameTarget(frame.target, this.#target)) return;
        this.#replica.receive({ type: "annotation_state", server_at_ms: frame.server_at_ms, state: frame.state, ...(frame.enabled === false ? { enabled: false } : {}) });
        return;
      case "document_annotation_changed":
        this.#replica.receive({ ...frame, type: "annotation_changed" });
        return;
      case "document_annotation_receipt":
        this.#replica.receive({ ...frame, type: "annotation_receipt" });
        return;
      case "document_annotation_presence":
        this.#replica.receive({ ...frame, type: "annotation_presence" });
    }
  }

  #encode(frame: Wire["ClientFrame"]): string | null {
    switch (frame.type) {
      case "annotation_presence":
        return encodeDocumentAnnotationFrame({ ...frame, type: "document_annotation_presence" });
      case "annotation_command": {
        const snapshot = this.#replica.getSnapshot();
        const layer = snapshot.status === "ready" ? snapshot.state?.layer : undefined;
        if (frame.layer_id === null || layer?.layer_id !== frame.layer_id) return null;
        const target = { document_id: layer.document_id, page: layer.page };
        return encodeDocumentAnnotationFrame({ type: "document_annotation_command", operation_id: frame.operation_id, target, layer_id: frame.layer_id, fence: frame.fence, command: frame.command });
      }
      case "annotation_state_request":
        return encodeDocumentAnnotationFrame({ type: "document_annotation_watch", target: this.#target });
    }
  }
}

function sameTarget(a: DocumentAnnotationTarget | null, b: DocumentAnnotationTarget | null): boolean {
  return a === b || (a !== null && b !== null && a.document_id === b.document_id && a.page === b.page);
}
