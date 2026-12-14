import type { components } from "../generated/screen-annotation-v1";
import type { SpaceClient } from "../space-client";

type Wire = components["schemas"];

export type ScreenAnnotationPoint = Wire["Point"];
export type ScreenAnnotationFrameSize = Wire["FrameSize"];
export type ScreenAnnotationShape = Wire["Shape"];
export type ScreenAnnotationDraft = Wire["Draft"];
export type ScreenAnnotationMark = Wire["Mark"];
export type ScreenAnnotationLayer = Wire["Layer"];
export type ScreenAnnotationState = Wire["State"];
export type ScreenAnnotationCommand = Wire["Command"];
export type ScreenAnnotationCursor = Wire["Cursor"];
export type ScreenAnnotationPresence = Wire["ServerPresence"];
export type DocumentAnnotationTarget = Wire["DocumentTarget"];
export type DocumentAnnotationLayer = Wire["DocumentLayer"];
export type DocumentAnnotationState = Wire["DocumentState"];
/** A layer the shared drawing surface can show: a screen share's, or one Document page's. */
export type AnnotationLayerState = ScreenAnnotationState | DocumentAnnotationState;

export type ScreenAnnotationTarget = {
  readonly layerId: string;
  readonly fence: number;
};

export type ScreenAnnotationSnapshot<State extends AnnotationLayerState = ScreenAnnotationState> =
  | { readonly status: "unavailable" | "connecting" }
  | {
      readonly status: "ready";
      readonly state: State | null;
      readonly presence: readonly ScreenAnnotationPresence[];
    };

export type ScreenAnnotationResult = Wire["ServerReceipt"]["result"] | { readonly kind: "unavailable" } | { readonly kind: "delivery_unknown" };

export interface ScreenAnnotationClient<State extends AnnotationLayerState = ScreenAnnotationState> {
  getSnapshot(): ScreenAnnotationSnapshot<State>;
  subscribe(listener: () => void): () => void;
  /** True only after this connection negotiated the baked-video extension. */
  supportsBurnIn?(): boolean;
  /** A monotonic estimate on Sync's clock. Use it to interpret expiry times, not for command authority. */
  serverNowMs(): number;
  /** Capture the target at gesture start. Never replace a stale fence on retry. */
  dispatch(target: ScreenAnnotationTarget, command: ScreenAnnotationCommand): Promise<ScreenAnnotationResult>;
  /** A latest-value update, not a command. Pass two nulls to remove this participant's presence. */
  setPresence(target: ScreenAnnotationTarget, cursor: ScreenAnnotationCursor | null, draft: ScreenAnnotationDraft | null): void;
}

const unavailable: ScreenAnnotationSnapshot = { status: "unavailable" };
const unavailableClient: ScreenAnnotationClient = {
  getSnapshot: () => unavailable,
  subscribe: () => () => undefined,
  serverNowMs: Date.now,
  dispatch: async () => ({ kind: "unavailable" }),
  setPresence: () => undefined,
};

/** Marks on presented Documents. One page is watched at a time per connection. */
export interface DocumentAnnotationClient extends ScreenAnnotationClient<DocumentAnnotationState> {
  /** Show the marks of one page for a Document view. The most recently opened view that is still open decides the page. */
  watch(target: DocumentAnnotationTarget): DocumentAnnotationWatch;
}

/** One Document view's page watch. Turning that view's page keeps its place among open views. */
export interface DocumentAnnotationWatch {
  show(target: DocumentAnnotationTarget): void;
  release(): void;
}

const unavailableDocumentClient: DocumentAnnotationClient = { ...unavailableClient, getSnapshot: () => unavailable, watch: () => ({ show: () => undefined, release: () => undefined }) };

const sessions = new WeakMap<SpaceClient, ScreenAnnotationClient>();
const documentSessions = new WeakMap<SpaceClient, DocumentAnnotationClient>();

/** @internal Registers the controllers of a constructed SpaceClient. */
export function registerAnnotationSession(client: SpaceClient, session: ScreenAnnotationClient, documents?: DocumentAnnotationClient): void {
  sessions.set(client, session);
  if (documents) documentSessions.set(client, documents);
}

/**
 * Gives a wrapper the screen and Document annotation of the SpaceClient it wraps. Annotation follows the client object,
 * so a host that hands Chalk its own object around a client (to log joins or swap a controller) calls this once;
 * otherwise the wrapper has no annotation and shares show no drawing tools.
 */
export function adoptAnnotation(wrapper: SpaceClient, client: SpaceClient): void {
  const session = sessions.get(client);
  if (session) sessions.set(wrapper, session);
  const documents = documentSessions.get(client);
  if (documents) documentSessions.set(wrapper, documents);
}

/** Returns a stable annotation controller; older Sync servers remain unavailable. */
export function screenAnnotationFor(client: SpaceClient): ScreenAnnotationClient {
  return sessions.get(client) ?? unavailableClient;
}

/** Returns a stable Document annotation controller; it stays unavailable when Sync does not offer it. */
export function documentAnnotationFor(client: SpaceClient): DocumentAnnotationClient {
  return documentSessions.get(client) ?? unavailableDocumentClient;
}
