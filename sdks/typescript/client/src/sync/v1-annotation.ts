import { DocumentAnnotationReplica } from "../screen-annotation/document-replica";
import { AnnotationReplica } from "../screen-annotation/replica";
import type { decodeInboundV1Frame } from "./v1-codec";
import type { v1NegotiatedExtensions } from "./v1-negotiated-extensions";
import type { V1ConnectionPhase, V1Socket } from "./v1-types";

type InboundFrame = ReturnType<typeof decodeInboundV1Frame>;
type Extensions = ReturnType<typeof v1NegotiatedExtensions>;
type Connection = { readonly socket: V1Socket | null; readonly phase: V1ConnectionPhase; readonly extensions: Extensions };
type Replicas = { readonly annotation: AnnotationReplica; readonly documentAnnotation: DocumentAnnotationReplica };

/** The screen and Document annotation replicas of one Sync connection. Each sends only while live and negotiated. */
export function createV1AnnotationReplicas(connection: () => Connection): Replicas {
  const sender = (negotiated: (extensions: Extensions) => boolean) => (wire: string) => {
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
  };
}

export function receiveV1AnnotationFrame(frame: InboundFrame, replicas: Replicas, extensions: Extensions, phase: V1ConnectionPhase): frame is Extract<InboundFrame, { readonly kind: "annotation" | "document_annotation" }> {
  if (frame.kind === "annotation") {
    if (extensions.annotation && phase === "live") replicas.annotation.receive(frame.value);
    return true;
  }
  if (frame.kind === "document_annotation") {
    if (extensions.documentAnnotation && phase === "live") replicas.documentAnnotation.receive(frame.value);
    return true;
  }
  return false;
}
