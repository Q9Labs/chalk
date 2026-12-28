import type { components } from "../generated/presenting-v1";
import type { PresentingFormatId } from "./files.gen";

export type PresentingWire = components["schemas"];
/** The page point in the middle of the presenter's view, in 65,535ths of the page. 0 and 65535 also mean that the view reaches that edge. */
export type PresentingView = { readonly x: number; readonly y: number };
export type PresentingDocument = {
  readonly documentId: string;
  readonly presenterId: string;
  readonly page: number;
  readonly zoom: number;
  /** The part of a zoomed page the presenter looks at. Null is the start of the page; a Sync that does not send it leaves it out. */
  readonly view?: PresentingView | null;
  readonly startedAtMs: number;
};
export type PresentingReplicaSnapshot = { readonly status: "connecting" | "unavailable" } | { readonly status: "ready"; readonly revision: number; readonly documents: readonly PresentingDocument[] };
export type PresentingCommandResult = { readonly kind: "accepted"; readonly revision: number } | { readonly kind: "rejected"; readonly reason: PresentingWire["Rejected"]["reason"] } | { readonly kind: "delivery_unknown" } | { readonly kind: "unavailable" };
export type PresentingDocumentPage = {
  readonly page: number;
  readonly width: number;
  readonly height: number;
  readonly status: "pending" | "ready";
  readonly imageUrl?: string;
  readonly thumbnailUrl?: string;
};
export type PresentingDocumentManifest = {
  readonly documentId: string;
  readonly attachmentId: string;
  readonly fileName: string;
  readonly status: "preparing" | "ready" | "failed";
  readonly failure?: { readonly code: string; readonly message: string };
  readonly pageCount?: number;
  readonly pages: readonly PresentingDocumentPage[];
};
export type PresentingSlice = {
  readonly status: "connecting" | "ready" | "unavailable";
  /** Whether the live Sync connection currently offers Presenting. */
  readonly available: boolean;
  /** The file formats this deployment currently accepts; the always-on formats until the server answers. */
  readonly formats: readonly PresentingFormatId[];
  readonly revision: number;
  readonly documents: readonly PresentingDocument[];
  readonly manifests: Readonly<Record<string, PresentingDocumentManifest>>;
};
