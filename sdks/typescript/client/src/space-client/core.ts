import { AnnotationSession } from "../screen-annotation/session";
import { DocumentAnnotationSession } from "../screen-annotation/document-session";
import { Clock, Context, Duration, Effect, Layer } from "effect";
import type { DirectPathMode } from "../direct-path";
import { requireParsedAccessGrant, type AccessGrant } from "../access/grant";
import { ConnectionLifecycleService, makeConnectionLifecycleLayer, type ConnectionLifecycleCapability } from "../connection";
import { ConnectionPlatformService, makeConnectionPlatformLayer, type ConnectionAccessReason, type ConnectionAccessRequest, type ConnectionDependencies } from "../connection/dependencies";
import type { ConnectionDiagnostic } from "../connection/diagnostics";
import type { LeaveInitiator } from "../connection/types";
import { createDefaultConnectionDependencies, type ProductionMediaPlatform, type ProductionSyncPlatform } from "../connection/production";
import * as apiUrls from "../api-urls";
import { appTelemetry, type AppTelemetry } from "../telemetry/app";
import { TelemetryOutbox } from "../telemetry/outbox";
import { createWebTelemetryPlatform } from "../telemetry/web-platform";
import { callEvents } from "./call-events";
import { makeControllerEffects, type ControllerEffects } from "./controller-effects";
import { foreign, normalizeClientError, SpaceClientError, type ClientEffect } from "./errors";
import { MediaDeviceSelection } from "./media-device-selection";
import { SpaceStore, SpaceStoreService, makeSpaceStoreLayer } from "./store";
import type { Participant } from "./participant-types";
import type { ClientEventHandler, ClientEventMap, ClientEventName, JoinOptions, SpaceClientOptions, SpaceSnapshot } from "./types";
import { DEFAULT_API_BASE_URL, defaultSyncUrl, normalizeBaseUrl } from "../urls";
export type PlatformConnectionAccess = (request?: ConnectionAccessRequest) => AccessGrant | Promise<AccessGrant>;
export type SpaceClientPlatform = {
  readonly apiBaseUrl?: string;
  readonly syncUrl?: string;
  /** Direct Sync URL tried before `syncUrl`, with fallback. Unset (the default) keeps today's single path. */
  readonly syncDirectUrl?: string;
  /** `off` keeps Sync and SFU signalling on the Tunnel even when the grant advertises a direct door; for a control run. Default `auto`. */
  readonly directPath?: DirectPathMode;
  readonly whiteboardUrl?: string | null;
  /** Runtime WebRTC and media-subscription behavior for the production media factory. */
  readonly media?: ProductionMediaPlatform;
  /** Runtime Sync lifecycle and socket behavior for the production Sync factory. */
  readonly sync?: ProductionSyncPlatform;
  readonly dependencies?: Partial<ConnectionDependencies>;
  /** Private adapter seam for runtimes that need the full refresh request. */
  readonly connectionAccess?: PlatformConnectionAccess;
  readonly fetch?: typeof globalThis.fetch;
  readonly randomUUID?: () => string;
  readonly syncStartupTimeoutMs?: number;
  readonly initialMicrophoneEnabled?: boolean;
  readonly initialCameraEnabled?: boolean;
  readonly onConnectionDiagnostic?: (event: ConnectionDiagnostic) => void;
};
export class SpaceClientCoreService extends Context.Service<SpaceClientCoreService, SpaceClientCore>()("@chalk/client/SpaceClientCore") {}
/** Production composition keeps every mutable owner inside a scoped Layer. */
export const makeSpaceClientCoreLayer = (options: SpaceClientOptions, platform: SpaceClientPlatform = {}) => {
  const apiBaseUrl = normalizeBaseUrl(platform.apiBaseUrl ?? options.baseUrl ?? DEFAULT_API_BASE_URL);
  const syncUrl = platform.syncUrl ?? defaultSyncUrl(apiBaseUrl);
  const telemetry = platform.dependencies?.telemetry ?? new TelemetryOutbox({ platform: createWebTelemetryPlatform(platform.fetch), endpoint: (tenantId) => apiUrls.telemetry(apiBaseUrl, tenantId) });
  const baseDependencies = {
    ...createDefaultConnectionDependencies({ apiBaseURL: apiBaseUrl, syncURL: syncUrl, syncDirectURL: platform.syncDirectUrl, directPath: platform.directPath, whiteboardURL: platform.whiteboardUrl, media: platform.media, sync: platform.sync }),
    telemetry,
    ...platform.dependencies,
  } satisfies ConnectionDependencies;
  const dependencies = baseDependencies;
  const lifecycle = makeConnectionLifecycleLayer({
    access: async (request) => requireParsedAccessGrant(await fetchAccessGrant({ request, options, platform })),
    apiBaseURL: apiBaseUrl,
    syncURL: syncUrl,
    syncStartupTimeoutMs: platform.syncStartupTimeoutMs,
    initialMicrophoneEnabled: platform.initialMicrophoneEnabled,
    initialCameraEnabled: platform.initialCameraEnabled,
    dependencies,
    diagnostics: {
      onEvent: (event) => {
        platform.onConnectionDiagnostic?.(event);
        const attributes = { event: event.event, state: event.state, epoch: event.epoch, ...(event.code ? { code: event.code } : {}), ...(event.sync ? { sync: event.sync } : {}), ...(event.recovery ? { recovery: event.recovery } : {}) };
        if (event.event === "recovery_exhausted") options.logger?.warn?.("SpaceClient connection event", attributes);
        else options.logger?.debug?.("SpaceClient connection event", attributes);
      },
    },
  });
  return makeSpaceClientCoreLayerFromServices(options, platform).pipe(Layer.provideMerge(Layer.mergeAll(makeSpaceStoreLayer, lifecycle, makeConnectionPlatformLayer(dependencies), liveClock(dependencies)))) as Layer.Layer<SpaceClientCoreService, never>;
};
/** Composes the core from replaceable native lifecycle/platform/store Layers. */
export const makeSpaceClientCoreLayerFromServices = (options: SpaceClientOptions, platform: SpaceClientPlatform = {}) =>
  Layer.effect(
    SpaceClientCoreService,
    Effect.gen(function* () {
      const store = yield* Effect.service(SpaceStoreService);
      const lifecycle = yield* Effect.service(ConnectionLifecycleService);
      const dependencies = yield* Effect.service(ConnectionPlatformService);
      const space = options.space.trim();
      if (space.length === 0) return yield* Effect.die(new TypeError("A Space slug is required"));
      if (typeof options.getAccess !== "function") return yield* Effect.die(new TypeError("getAccess is required"));
      const apiBaseUrl = normalizeBaseUrl(platform.apiBaseUrl ?? options.baseUrl ?? DEFAULT_API_BASE_URL);
      const selection = new MediaDeviceSelection(dependencies.mediaDevices);
      const controllers = yield* makeControllerEffects({
        offlineActionsStorage: options.offlineActionsStorage,
        offlineActionsStorageKey: `chalk:offline-actions:${JSON.stringify([apiBaseUrl, space])}`,
        apiBaseUrl,
        connection: lifecycle,
        store,
        mediaDeviceSelection: selection,
        featureFactories: dependencies,
        fetch: platform.fetch,
      });
      return yield* Effect.acquireRelease(
        Effect.sync(() => new SpaceClientCore(lifecycle, store, controllers, dependencies.telemetry ? appTelemetry(dependencies.telemetry) : silentTelemetry, dependencies.mediaDevices.verifiedAnnotationCapture)),
        (core) => Effect.sync(() => core.dispose()),
      );
    }),
  );
/** Stands in when the platform gave no outbox, so an app can always call `telemetry`. */
const silentTelemetry: AppTelemetry = { sessionId: "", problemReported: () => undefined, renderCrashed: () => undefined };
export class SpaceClientCore {
  readonly controllers: ControllerEffects;
  readonly annotation: AnnotationSession;
  readonly documentAnnotation: DocumentAnnotationSession;
  readonly telemetry: AppTelemetry;
  readonly #connection: ConnectionLifecycleCapability;
  readonly #store: SpaceStore;
  readonly #handlers: {
    [TEvent in ClientEventName]: Set<ClientEventHandler<TEvent>>;
  } = { participantJoined: new Set(), participantLeft: new Set(), focusChanged: new Set(), episodeEnded: new Set(), screenShareStarted: new Set(), screenShareStopped: new Set(), error: new Set(), callEvent: new Set() };
  #disposed = false;
  #episodeEnded = false;
  #previous: SpaceSnapshot;
  #unsubscribeConnection: (() => void) | null = null;
  #unsubscribeStore: (() => void) | null = null;
  constructor(connection: ConnectionLifecycleCapability, store: SpaceStore, controllers: ControllerEffects, telemetry: AppTelemetry, verifiedCapture?: ConstructorParameters<typeof AnnotationSession>[1]) {
    this.telemetry = telemetry;
    this.#connection = connection;
    this.annotation = new AnnotationSession(connection, verifiedCapture);
    this.documentAnnotation = new DocumentAnnotationSession(connection);
    this.#store = store;
    this.controllers = controllers;
    this.#store.updateConnection(connection.getSnapshot());
    this.#previous = this.#store.getSnapshot();
    this.#unsubscribeStore = this.#store.subscribe(() => this.#publishStore());
    this.#unsubscribeConnection = connection.subscribe(() => {
      const snapshot = connection.getSnapshot();
      const episode = snapshot.episode ?? this.#store.getSnapshot().connection.episode;
      this.#store.updateConnection(snapshot);
      const newlyEnded = snapshot.episodeEnded && !this.#episodeEnded;
      this.#episodeEnded = snapshot.episodeEnded ?? false;
      if (newlyEnded) this.#emit("episodeEnded", { episode, reason: snapshot.episodeEndReason });
    });
  }
  getSnapshot = (): SpaceSnapshot => this.#store.getSnapshot();
  get changes() {
    return this.#store.changes;
  }
  subscribe = (listener: () => void): (() => void) => this.#store.subscribe(listener);
  join(options: JoinOptions = {}): ClientEffect<void> {
    return Effect.sync(() => this.#requireActive()).pipe(
      Effect.andThen(this.#connection.configureJoin(options)),
      Effect.tap(() => Effect.sync(() => this.controllers.media.configure(options))),
      Effect.andThen(this.#selectDevices(options)),
      Effect.andThen(this.#connection.join()),
      Effect.andThen(options.displayName === undefined ? Effect.void : this.controllers.participants.renameSelf(options.displayName)),
      Effect.catchTag("ConnectionLifecycleFailure", (failure) => Effect.fail(failure.code === "episode_ended" ? new SpaceClientError({ code: "episode.ended", recoverable: failure.recoverable, message: failure.message }) : failure)),
      Effect.mapError(normalizeClientError),
    );
  }
  #selectDevices({ microphoneDeviceId, cameraDeviceId, speakerDeviceId }: JoinOptions): ClientEffect<void> {
    const { media } = this.controllers;
    return Effect.all([
      microphoneDeviceId ? media.selectMicrophone(microphoneDeviceId) : Effect.void,
      cameraDeviceId ? media.selectCamera(cameraDeviceId) : Effect.void,
      // A runtime without output selection keeps the system speaker; that never blocks joining.
      speakerDeviceId ? media.selectSpeaker(speakerDeviceId).pipe(Effect.ignore) : Effect.void,
    ]).pipe(Effect.asVoid);
  }
  leave(initiator?: LeaveInitiator): ClientEffect<void> {
    return this.#connection.leave(initiator).pipe(Effect.mapError(normalizeClientError));
  }
  endEpisode(): ClientEffect<void> {
    return this.#connection
      .runCommand(({ sync }) => this.#connection.runEpisodeEnd(foreign(() => sync.endEpisode())))
      .pipe(Effect.tap(() => this.#connection.leave()))
      .pipe(Effect.asVoid, Effect.mapError(normalizeClientError));
  }
  extendEpisode(minutes: number): ClientEffect<void> {
    return this.#connection.runCommand(({ sync }) => foreign(() => sync.extendEpisode(minutes))).pipe(Effect.asVoid, Effect.mapError(normalizeClientError));
  }
  on<TEvent extends ClientEventName>(event: TEvent, handler: ClientEventHandler<TEvent>): () => void {
    this.#handlers[event].add(handler);
    return () => this.#handlers[event].delete(handler);
  }
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.annotation.dispose();
    this.documentAnnotation.dispose();
    this.#unsubscribeConnection?.();
    this.#unsubscribeStore?.();
    this.#unsubscribeConnection = null;
    this.#unsubscribeStore = null;
    this.#clearHandlers();
  }
  #clearHandlers(): void {
    for (const handlers of Object.values(this.#handlers)) handlers.clear();
  }
  #publishStore(): void {
    const previous = this.#previous;
    const next = this.#store.getSnapshot();
    if (previous === next) return;
    this.#previous = next;
    this.#emitChanges(previous, next);
  }
  #emitChanges(previous: SpaceSnapshot, next: SpaceSnapshot): void {
    this.#emitParticipantChanges(previous, next);
    this.#emitScreenShareChanges(previous, next);
    this.#emitErrorChange(previous, next);
    this.#emitCallEvents(previous, next);
  }
  #emitCallEvents(previous: SpaceSnapshot, next: SpaceSnapshot): void {
    const micTurnedOff = previous.media.local.microphone.state !== next.media.local.microphone.state;
    const ownMicrophoneOff = micTurnedOff && this.controllers.media.consumeOwnMicrophoneOff();
    for (const event of callEvents(previous, next, ownMicrophoneOff)) this.#emit("callEvent", { event });
  }
  #emitParticipantChanges(previous: SpaceSnapshot, next: SpaceSnapshot): void {
    const before = new Map(previous.participants.roster.map((participant) => [participant.participantId, participant]));
    const after = new Map(next.participants.roster.map((participant) => [participant.participantId, participant]));
    for (const participant of after.values()) if (!before.has(participant.participantId)) this.#emit("participantJoined", { participant });
    for (const participant of before.values()) if (!after.has(participant.participantId)) this.#emit("participantLeft", { participant });
    for (const participant of after.values()) {
      const prior = before.get(participant.participantId);
      if (prior && !sameFocus(prior.focus, participant.focus)) this.#emit("focusChanged", { participant });
    }
  }
  #emitScreenShareChanges(previous: SpaceSnapshot, next: SpaceSnapshot): void {
    const previousShares = screenShares(previous);
    const nextShares = screenShares(next);
    for (const participantId of nextShares) if (!previousShares.has(participantId)) this.#emit("screenShareStarted", { participantId });
    for (const participantId of previousShares) if (!nextShares.has(participantId)) this.#emit("screenShareStopped", { participantId });
  }
  #emitErrorChange(previous: SpaceSnapshot, next: SpaceSnapshot): void {
    if (next.connection.lastError && next.connection.lastError !== previous.connection.lastError) this.#emit("error", { error: new SpaceClientError(next.connection.lastError) });
  }
  #emit<TEvent extends ClientEventName>(event: TEvent, value: ClientEventMap[TEvent]): void {
    for (const handler of this.#handlers[event])
      try {
        handler(value);
      } catch {
        /* consumer handlers never own lifecycle */
      }
  }
  #requireActive(): void {
    if (this.#disposed) throw new SpaceClientError({ code: "connection.invalid_state", recoverable: false, message: "The SpaceClient has been disposed. Rejoin the call." });
  }
}
const FOCUS_KEYS = ["appState", "windowed", "steppedAway", "allowed"] as const;
function sameFocus(left: Participant["focus"], right: Participant["focus"]): boolean {
  return FOCUS_KEYS.every((key) => left?.[key] === right?.[key]);
}

function liveClock(dependencies: ConnectionDependencies) {
  return Layer.succeed(Clock.Clock, {
    currentTimeMillisUnsafe: dependencies.clock.now,
    currentTimeMillis: Effect.sync(dependencies.clock.now),
    currentTimeNanosUnsafe: () => BigInt(dependencies.clock.now()) * 1000000n,
    currentTimeNanos: Effect.sync(() => BigInt(dependencies.clock.now()) * 1000000n),
    // The injected clock is the only time source, so elapsed time follows it too (and a test clock drives both).
    monotonicTimeNanosUnsafe: () => BigInt(dependencies.clock.now()) * 1000000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(dependencies.clock.now()) * 1000000n),
    sleep: (duration: Duration.Duration) =>
      Effect.callback((resume) => {
        const handle = dependencies.clock.setTimeout(() => resume(Effect.void), Duration.toMillis(duration));
        return Effect.sync(() => dependencies.clock.clearTimeout(handle));
      }),
  });
}
async function fetchAccessGrant(input: { readonly request?: ConnectionAccessRequest; readonly options: SpaceClientOptions; readonly platform: SpaceClientPlatform }): Promise<unknown> {
  if (input.platform.connectionAccess) return input.platform.connectionAccess(input.request);
  return input.options.getAccess({
    space: input.options.space.trim(),
    reason: accessReason(input.request?.reason),
    replaceMediaConnection: input.request?.replaceMediaConnection ?? false,
    expectedMediaConnectionId: input.request?.expectedMediaConnectionId,
    currentMediaToken: input.request?.replaceMediaConnection ? input.request.currentMediaToken : undefined,
    signal: input.request?.signal,
  });
}
function accessReason(reason: ConnectionAccessReason | undefined): "join" | "refresh" | "retry" {
  if (reason === undefined || reason === "join") return "join";
  if (reason === "scheduled_refresh") return "refresh";
  return "retry";
}
function screenShares(snapshot: SpaceSnapshot): ReadonlySet<string> {
  const participants = new Set(snapshot.media.remote.filter((publication) => publication.source === "screen").map((publication) => publication.participantId));
  if (snapshot.media.screenShare.state === "enabled" && snapshot.self.participantId) participants.add(snapshot.self.participantId);
  return participants;
}
