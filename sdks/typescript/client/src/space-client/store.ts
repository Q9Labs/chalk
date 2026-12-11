import { Context, Effect, Layer, Stream, SubscriptionRef } from "effect";
import { connectionErrorCode } from "./errors";
import { presentingFormatIdsFor } from "../presenting/files";
import { connectingAgents } from "../agents/link";
import { structurallyEqual } from "./structural-equal";
import type { ConnectionLifecycleSnapshot } from "../connection";
import type { ConnectionSlice, MediaSlice, SpaceSnapshot } from "./types";

const INTERRUPTED_CONNECTION_PHASES = new Set<ConnectionLifecycleSnapshot["connection"]["sync"]>(["unresponsive", "connecting", "recovering", "stopped"]);

const empty = <T>(value: T): T => Object.freeze(value);
const EMPTY = empty({
  connection: empty({ status: "idle", episode: null, lastError: null, episodeEnded: false, removedByHost: false, timedOut: false }),
  self: empty({ participantId: null, displayName: null, role: null, capabilities: empty([]), handRaised: false, can: () => false }),
  participants: empty({ roster: empty([]), admissionQueue: empty([]), admissionPolicy: null }),
  media: empty({
    devices: empty({ microphones: empty([]), cameras: empty([]), speakers: empty([]) }),
    selection: empty({ microphone: null, camera: null, speaker: null }),
    local: empty({ microphone: empty({ source: "microphone", state: "unavailable", track: null }), camera: empty({ source: "camera", state: "unavailable", track: null }), screen: empty({ source: "screen", state: "unavailable", track: null }) }),
    remote: empty([]),
    screenShare: empty({ source: "screen", state: "unavailable", track: null, hasAudio: false }),
    incomingRequests: empty([]),
    audioPlayback: empty({ blocked: false }),
    dataSaver: "off",
  }),
  chat: empty({ status: "idle", messages: empty([]), pendingSends: empty([]), readReceipts: empty([]), unreadCount: 0, pagination: empty({ cursor: null, hasOlder: false, historyTruncated: false }), lastError: null }),
  reactions: empty({ active: empty([]) }),
  recording: empty({ current: null }),
  offline: empty({ pending: empty([]), decisionNeeded: false, policy: "send" }),
  whiteboard: empty({ open: false, engine: empty({ status: "unsubscribed", sceneId: null, revision: null, presenting: false, error: null }), access: empty({ canDraw: false, policy: null, permissions: empty([]) }) }),
  presenting: empty({ status: "connecting", available: false, formats: presentingFormatIdsFor(), revision: 0, documents: empty([]), manifests: empty({}) }),
  agents: connectingAgents,
}) satisfies SpaceSnapshot;

export class SpaceStore {
  readonly #listeners = new Set<() => void>();
  readonly #ref: SubscriptionRef.SubscriptionRef<SpaceSnapshot>;

  constructor(ref?: SubscriptionRef.SubscriptionRef<SpaceSnapshot>) {
    this.#ref = ref ?? Effect.runSync(SubscriptionRef.make<SpaceSnapshot>(EMPTY));
  }

  /** Builds the store inside a Layer without executing an Effect at module load. */
  static make(): Effect.Effect<SpaceStore> {
    return SubscriptionRef.make<SpaceSnapshot>(EMPTY).pipe(Effect.map((ref) => new SpaceStore(ref)));
  }

  getSnapshot = (): SpaceSnapshot => SubscriptionRef.getUnsafe(this.#ref);
  /** Every snapshot change, including the current value, for Effect consumers. */
  get changes(): Stream.Stream<SpaceSnapshot> {
    return SubscriptionRef.changes(this.#ref);
  }
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
  updateConnection(snapshot: ConnectionLifecycleSnapshot): void {
    const current = this.getSnapshot().connection;
    const error = connectionError(snapshot.failure);
    const next: ConnectionSlice = {
      status: connectionStatus(snapshot),
      syncHealth: snapshot.connection.syncHealth,
      ...(snapshot.connection.serverDrain && connectionStatus(snapshot) === "reconnecting" ? { serverDrain: true } : {}),
      episode: snapshot.episode,
      lastError: structurallyEqual(current.lastError, error) ? current.lastError : error,
      episodeEnded: snapshot.episodeEnded ?? false,
      episodeEndReason: snapshot.episodeEndReason,
      removedByHost: snapshot.removedByHost ?? false,
      timedOut: snapshot.timedOut ?? false,
      ...(snapshot.capacityWait ? { capacityWait: snapshot.capacityWait } : {}),
    };
    this.update("connection", empty(next));
  }
  select(kind: keyof MediaSlice["selection"], deviceId: string): void {
    const current = this.getSnapshot();
    this.update("media", empty({ ...current.media, selection: empty({ ...current.media.selection, [kind]: deviceId }) }));
  }
  update<TSlice extends keyof SpaceSnapshot>(key: TSlice, value: SpaceSnapshot[TSlice]): void {
    const current = this.getSnapshot();
    if (structurallyEqual(current[key], value)) return;
    const next = empty({ ...current, [key]: value });
    Effect.runSync(SubscriptionRef.set(this.#ref, next));
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch (cause) {
        // A failing observer must not interrupt the connection, but it must not vanish either.
        queueMicrotask(() => {
          throw cause;
        });
      }
    }
  }
}

/** Store capability shared by the Effect-native client composition. */
export class SpaceStoreService extends Context.Service<SpaceStoreService, SpaceStore>()("@chalk/client/SpaceStore") {}

export const makeSpaceStoreLayer = Layer.effect(SpaceStoreService, SpaceStore.make());
export const makeFakeSpaceStoreLayer = (store = new SpaceStore()) => Layer.succeed(SpaceStoreService, store);

function connectionError(failure: ConnectionLifecycleSnapshot["failure"]): ConnectionSlice["lastError"] {
  return failure
    ? empty({
        code: connectionErrorCode(failure.code, failure.action),
        recoverable: failure.recoverable,
        message: failure.message,
        ...(failure.sync ? { sync: failure.sync } : {}),
        ...(failure.mediaHttpStatus === undefined ? {} : { mediaHttpStatus: failure.mediaHttpStatus }),
        ...(failure.mediaIceFailure ? { mediaIceFailure: true } : {}),
        ...(failure.devices ? { devices: failure.devices } : {}),
        ...(failure.permissionBlock ? { permissionBlock: failure.permissionBlock } : {}),
      })
    : null;
}

function connectionStatus(snapshot: ConnectionLifecycleSnapshot): ConnectionSlice["status"] {
  const interrupted = INTERRUPTED_CONNECTION_PHASES.has(snapshot.connection.sync) || INTERRUPTED_CONNECTION_PHASES.has(snapshot.connection.media);
  return snapshot.state === "live" && interrupted ? "reconnecting" : snapshot.state;
}
