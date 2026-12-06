import { createAgentsLink, type AgentsLink } from "../agents/link";
import { PresentingReplica } from "../presenting/replica";
import { DocumentAnnotationReplica } from "../screen-annotation/document-replica";
import { AnnotationReplica } from "../screen-annotation/replica";
import type { V1ConnectionPhase, V1Socket } from "./v1-types";
import type { decodeInboundV1Frame } from "./v1-codec";
import type { v1NegotiatedExtensions } from "./v1-negotiated-extensions";

type InboundFrame = ReturnType<typeof decodeInboundV1Frame>;
type Extensions = ReturnType<typeof v1NegotiatedExtensions>;

type ExtensionConnection = {
  readonly socket: V1Socket | null;
  readonly phase: V1ConnectionPhase;
  readonly extensions: Extensions;
};

export type V1ExtensionReplicas = { readonly annotation: AnnotationReplica; readonly documentAnnotation: DocumentAnnotationReplica; readonly presenting: PresentingReplica; readonly agents: AgentsLink };

/** The replicas of the extensions Sync may negotiate. Each sends only on a live connection that negotiated its extension. */
export function createV1ExtensionReplicas(connection: () => ExtensionConnection, ports: { readonly requestId: () => string; readonly recover: () => void }): V1ExtensionReplicas {
  const sender =
    (negotiated: (extensions: Extensions) => boolean) =>
    (wire: string): boolean => {
      const current = connection();
      if (!current.socket || current.phase !== "live" || !negotiated(current.extensions)) return false;
      try {
        current.socket.send(wire);
        return true;
      } catch {
        return false;
      }
    };
  return {
    annotation: new AnnotationReplica(sender((extensions) => extensions.annotation)),
    documentAnnotation: new DocumentAnnotationReplica(sender((extensions) => extensions.documentAnnotation)),
    presenting: new PresentingReplica(sender((extensions) => extensions.presenting)),
    agents: createAgentsLink({ send: sender((extensions) => extensions.agents), requestId: ports.requestId, messageId: ports.requestId, invalid: ports.recover }),
  };
}

/**
 * Hands an extension's frame to its replica and returns false for a base Sync frame. Annotation and presenting frames
 * count only on a live connection that negotiated them; agents frames follow the welcome, before the connection is live.
 */
export function receiveV1ExtensionFrame(frame: InboundFrame, replicas: V1ExtensionReplicas, extensions: Extensions, phase: V1ConnectionPhase): frame is Exclude<InboundFrame, { readonly kind: "base" }> {
  switch (frame.kind) {
    case "base":
      return false;
    case "agents":
      replicas.agents.receive(frame.value);
      return true;
    case "annotation":
      if (extensions.annotation && phase === "live") replicas.annotation.receive(frame.value);
      return true;
    case "document_annotation":
      if (extensions.documentAnnotation && phase === "live") replicas.documentAnnotation.receive(frame.value);
      return true;
    case "presenting":
      if (extensions.presenting && phase === "live") replicas.presenting.receive(frame.value);
      return true;
  }
}

export function disconnectV1Extensions(replicas: V1ExtensionReplicas, terminal: boolean): void {
  replicas.annotation.disconnected(terminal);
  replicas.documentAnnotation.disconnected(terminal);
  replicas.presenting.disconnected(terminal);
  replicas.agents.disconnected(terminal);
}
