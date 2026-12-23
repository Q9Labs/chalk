import { episodeEndedNow, episodeStatusRetryDelay, readEpisodeStatus, statusCredentialsRejected, statusIsEnded } from "./episode-status";
import { formatSyncConnectDiagnostic, syncConnectFailureCode } from "../sync/connect-diagnostics";
import { SYNC_STARTUP_TIMEOUT_MS } from "../sync/dial-deadline";
import { scheduleForegroundDeadline } from "../foreground-deadline";
import { screenAwakeWhileInCall } from "./screen-wake-lock";
import { makeInjectedClockLayer } from "./clock-layer";
import { Clock, Context, Deferred, Effect, Exit, Fiber, Layer, Queue, Scope, SubscriptionRef } from "effect";
import { SFUError, type ConnectionMediaSnapshot } from "../media";
import { V1SyncError, type V1EpisodeSnapshot } from "../sync";
import { ConnectionAccessFailure, ConnectionAccessService, makeConnectionAccessLayer } from "../access/manager";
import { AccessGrantError, type ParsedAccessGrant } from "../access/grant";
import { accessUnavailableMessage, waitingForRoom, waitingSnapshot, type CapacityWait } from "./room-wait";
import type { ConnectionLifecycleSnapshot, ConnectionOptions, ConnectionPorts } from "./index";
import { ConnectionDiagnostics, isReportedDiagnostic, type ConnectionDiagnostic, type ConnectionJoinTraceEvent, type ConnectionJoinTraceStep } from "./diagnostics";
import { ConnectionPlatformService, makeConnectionPlatformLayer, type ConnectionDependencies, type ConnectionMediaClient, type ConnectionSyncClient } from "./dependencies";
import { acquireInitialMedia, captureFrom, releaseLocalTracks, type InitialMedia } from "./initial-media";
import { besideCapture, captureWarning, startInitialCapture, type InitialCapture } from "./initial-capture";
import { ConnectionLifecycleFailure, lifecycleFailure, type LifecycleFailureCode, mediaDeviceFields, mediaIceFailureField, mediaRefusalField } from "./lifecycle-failure";
import { classifyMediaFailure, type GrantedMedia } from "../media/failure-diagnostics";
import { episodeNoLongerActive, mediaAccessRejected, sfuAccessRejected } from "./access-rejection";
import { createMediaStateReporter } from "./media-state-report";
import { refusedByLapsedSeat, SeatRejoinBudget, seatLapsed } from "./seat-rejoin";
import { episodeEnded, episodeFor, needsEpisodeCheck, subjectFor, syncSubjectMismatched, transportPhase } from "./snapshot-fields";
import { createDefaultConnectionDependencies } from "./production";
import { callEndReason, createOutageClock, makeJoinAttempt, makeLeaveCause, telemetryCredential } from "./telemetry";
import type { TelemetrySink } from "../telemetry/types";
import { diagnosticEvent, transportEvent } from "../telemetry/events";
import type { TransportDiagnostic } from "../transport-diagnostics";
import { ConnectionError, type ConnectionFailure, type ConnectionState, type LeaveInitiator } from "./types";
// SFU negotiation can take 35s; the lifecycle waiting budget must not cancel its ownership.
const MEDIA_RECOVERY_TIMEOUT_MS = 60000;
type SyncRecoveryAttempt = {
  client: ConnectionSyncClient | null;
  expiresAt: number | null;
  started: boolean;
};
type MediaRecoveryAttempt = {
  expiresAt: number | null;
};
// Sync's provider worker allows 35s for durable cleanup; leave time for its acknowledgement too.
const LEAVE_TIMEOUT_MS = 40000;
// The seat lease outlives its last renewal by 120 s plus a 1 s sweep (presence.ex), so Sync recovery outlasts the held seat.
const SEAT_HOLD_MS = 125000;
const MAX_RECOVERY_ATTEMPTS = 3;
const REFRESH_RETRY_MS = 5000;
const RECONNECT_GRACE_MS = 250;
const BACKGROUND_RETRY_MAX_MS = 60000;
type RecoveryKind = "sync" | "media";
type EpisodeControl = NonNullable<V1EpisodeSnapshot["control"]>;
type RecoveryPlan = {
  readonly kind: RecoveryKind;
  readonly deadline: number;
  readonly attempts: number | null;
  readonly delays: readonly number[];
};
export type ConnectionLifecycleCapability = {
  readonly snapshotRef: SubscriptionRef.SubscriptionRef<ConnectionLifecycleSnapshot>;
  readonly changes: typeof SubscriptionRef.changes<ConnectionLifecycleSnapshot>;
  readonly getSnapshot: () => ConnectionLifecycleSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly subscribePorts: (listener: (ports: ConnectionPorts | null) => void) => () => void;
  readonly subscribeScreenEnded: (listener: () => void) => () => void;
  readonly subscribeSeatLost: (listener: () => void) => () => void;
  readonly getDiagnostics: () => readonly ConnectionDiagnostic[];
  readonly getJoinTrace: () => readonly ConnectionJoinTraceEvent[];
  /** Where controllers say what happened to the call. Absent when the platform has no outbox. */
  readonly telemetry?: TelemetrySink;
  readonly setInitialMedia: (
    provider: InitialMedia,
    intent?: () => Readonly<{
      microphone: boolean;
      camera: boolean;
    }>,
    start?: (media: ConnectionMediaClient, capture: InitialCapture) => Effect.Effect<void, unknown>,
  ) => Effect.Effect<void>;
  readonly configureJoin: (
    intent: Readonly<{
      microphone?: boolean;
      camera?: boolean;
    }>,
  ) => Effect.Effect<boolean, ConnectionLifecycleFailure>;
  readonly getSyncToken: () => Effect.Effect<string, ConnectionLifecycleFailure>;
  readonly confirmEpisodeEnded: Effect.Effect<void>;
  readonly runEpisodeEnd: <E>(operation: Effect.Effect<unknown, E>) => Effect.Effect<void, E>;
  readonly join: () => Effect.Effect<void, ConnectionLifecycleFailure>;
  readonly leave: (initiator?: LeaveInitiator) => Effect.Effect<void, ConnectionLifecycleFailure>;
  readonly runCommand: <A, E>(operation: (ports: ConnectionPorts) => Effect.Effect<A, E>) => Effect.Effect<A, ConnectionLifecycleFailure | E>;
  readonly runPortCommand: <A, E>(operation: () => Effect.Effect<A, E>) => Effect.Effect<A, ConnectionLifecycleFailure | E>;
  readonly nowUnsafe: () => number;
  readonly scheduleUnsafe: (callback: () => void, milliseconds: number) => unknown;
  readonly cancelScheduleUnsafe: (handle: unknown) => void;
  readonly createId: () => string;
  readonly recordTransportDiagnostic: (event: TransportDiagnostic) => void;
};
export class ConnectionLifecycleService extends Context.Service<ConnectionLifecycleService, ConnectionLifecycleCapability>()("@chalk/client/ConnectionLifecycle") {}
type Model = {
  state: ConnectionState;
  sync: ConnectionSyncClient | null;
  media: ConnectionMediaClient | null;
  syncSnapshot: V1EpisodeSnapshot | null;
  syncNoticeUnresponsive: boolean;
  mediaSnapshot: ConnectionMediaSnapshot | null;
  failure: ConnectionFailure | null;
  initialMedia: InitialMedia;
  startInitialMedia: ((media: ConnectionMediaClient, capture: InitialCapture) => Effect.Effect<void, unknown>) | null;
  initialMediaIntent: (() => Readonly<{ microphone: boolean; camera: boolean }>) | null;
  intent: {
    microphone: boolean;
    camera: boolean;
  };
  episodeEndConfirmed: boolean;
  episodeEndReason: EpisodeControl["endReason"];
  removedByHost: boolean;
  timedOut: boolean;
  capacityWait?: CapacityWait; // the join waits for room for the call to start
  activeScope: Scope.Closeable | null;
  syncBindingCleanup: (() => void) | null;
  mediaBindingCleanup: (() => void) | null;
  refreshFiber: Fiber.Fiber<void, unknown> | null;
  recoveryFiber: Fiber.Fiber<void, unknown> | null;
  refreshFailures: number;
  refreshInFlight: boolean;
  recoveryQueued: RecoveryKind | null;
  joinCancelled: boolean;
  admissionCleanupConfirmed: boolean;
  closed: boolean;
  epoch: number;
};
type Work = {
  readonly effect: Effect.Effect<unknown, unknown>;
  readonly deferred: Deferred.Deferred<unknown, unknown>;
  readonly join: boolean;
};
/**
 * Effect-owned lifecycle actor. All mutable lifecycle state changes on its
 * Queue; browser/media/sync callbacks only enqueue work back into the actor.
 */
export const makeConnectionLifecycleLayer = (options: ConnectionOptions) => {
  const defaults = createDefaultConnectionDependencies({ apiBaseURL: options.apiBaseURL, syncURL: options.syncURL });
  const platform = { ...defaults, ...options.dependencies } satisfies ConnectionDependencies;
  const access = makeConnectionAccessLayer(
    (request) =>
      Effect.tryPromise({
        try: (signal) => Promise.resolve(options.access(request ? { ...request, signal } : undefined)),
        catch: (cause) => (cause instanceof ConnectionAccessFailure ? cause : new ConnectionAccessFailure({ code: accessRejected(cause) || episodeNoLongerActive(cause) ? "access.invalid" : "access.unavailable", cause })),
      }),
    options.accessRefreshWindowMs,
  );
  const clock = makeInjectedClockLayer(platform.clock);
  const lifecycle = makeConnectionLifecycleLayerFromServices(options)
    .pipe(Layer.provide(Layer.mergeAll(access, makeConnectionPlatformLayer(platform))))
    .pipe(Layer.provide(clock));
  // Clock is a Context reference in Effect 4; provide builds it eagerly even
  // though the reference remains in the conditional Layer requirement type.
  return lifecycle as Layer.Layer<ConnectionLifecycleService, never>;
};
export const makeFakeConnectionLifecycleLayer = makeConnectionLifecycleLayer;
const makeConnectionLifecycleLayerFromServices = (options: Omit<ConnectionOptions, "access" | "dependencies">) =>
  Layer.effect(
    ConnectionLifecycleService,
    Effect.gen(function* () {
      const access = yield* Effect.service(ConnectionAccessService);
      const platform = yield* Effect.service(ConnectionPlatformService);
      const clock = yield* Clock.Clock;
      const context = yield* Effect.context<ConnectionAccessService | ConnectionPlatformService | Clock.Clock>();
      const serviceScope = yield* Effect.scope;
      const telemetry = platform.telemetry;
      const leaveCause = makeLeaveCause(telemetry);
      telemetry?.bind({ current: () => telemetryCredential(access.currentUnsafe()), refresh: () => toPromise(access.refresh("access_retry", false)).then(() => undefined) });
      const outage = createOutageClock(() => clock.currentTimeMillisUnsafe());
      telemetry?.onClosing(() => (["joining", "live", "reconnecting"].includes(model.state) ? telemetry.obs.fact("client.call_ended", { client_session_id: telemetry.clientSessionId, end_reason: "page_closed" }) : undefined));
      const grantedMedia = (): GrantedMedia => initialCapture?.settled()?.granted ?? { granted_audio: "unknown", granted_video: "unknown" };
      let mediaFailure: ConnectionDiagnostic["media"];
      const diagnostics = new ConnectionDiagnostics({
        now: () => clock.currentTimeMillisUnsafe(),
        ...options.diagnostics,
        onEvent: (event) => {
          if (isReportedDiagnostic(event)) telemetry?.record(diagnosticEvent(event));
          options.diagnostics?.onEvent?.(event);
        },
      });
      const joinAttempt = makeJoinAttempt({ telemetry, now: () => clock.currentTimeMillisUnsafe(), trace: () => diagnostics.joinTrace() });
      const onTransportDiagnostic = (event: TransportDiagnostic) => telemetry?.record(transportEvent(event));
      const onTransportPath = (transport: import("../direct-path").TransportPath) => diagnostics.record({ event: "transport_path", state: model.state, epoch: model.epoch, transport });
      const snapshotRef = yield* SubscriptionRef.make<ConnectionLifecycleSnapshot>(idleSnapshot());
      const queue = yield* Queue.unbounded<Work>();
      const listeners = new Set<() => void>();
      const portListeners = new Set<(ports: ConnectionPorts | null) => void>();
      const screenEndedListeners = new Set<() => void>();
      const seatLostListeners = new Set<() => void>();
      let joinDeferred: Deferred.Deferred<void, ConnectionLifecycleFailure> | null = null;
      let activeJoin: Fiber.Fiber<void, ConnectionLifecycleFailure> | null = null;
      let initialCapture: InitialCapture | null = null;
      const seatRejoins = new SeatRejoinBudget();
      let fallbackIdentifier = 0;
      let emittedPorts: ConnectionPorts | null = null;
      let foregroundRecoveryDeadline = 0;
      let pendingEpisodeEnd: Deferred.Deferred<void> | null = null;
      let rejectionCheck: { readonly epoch: number; readonly binding: string | undefined; failure: ConnectionLifecycleFailure } | null = null;
      const model: Model = {
        state: "idle",
        sync: null,
        media: null,
        syncSnapshot: null,
        syncNoticeUnresponsive: false,
        mediaSnapshot: null,
        failure: null,
        startInitialMedia: null,
        initialMedia: captureFrom(platform.mediaDevices),
        initialMediaIntent: null,
        intent: { microphone: options.initialMicrophoneEnabled ?? false, camera: options.initialCameraEnabled ?? false },
        episodeEndConfirmed: false,
        episodeEndReason: undefined,
        removedByHost: false,
        timedOut: false,
        activeScope: null,
        syncBindingCleanup: null,
        mediaBindingCleanup: null,
        refreshFiber: null,
        recoveryFiber: null,
        refreshFailures: 0,
        refreshInFlight: false,
        recoveryQueued: null,
        joinCancelled: false,
        admissionCleanupConfirmed: true,
        closed: false,
        epoch: 0,
      };
      const mediaAttempt: MediaRecoveryAttempt = { expiresAt: null };
      const foreign = <A>(operation: () => Promise<A>, code: LifecycleFailureCode = "internal_error", message = "A browser transport operation failed"): Effect.Effect<A, ConnectionLifecycleFailure> =>
        Effect.tryPromise({ try: operation, catch: (cause) => (accessRejected(cause) ? lifecycleFailure("invalid_access", false, "Access was rejected", cause) : sfuAccessRejected(cause) ? failureFromCause(cause, code, message) : lifecycleFailure(code, true, message, cause)) });
      const withinForegroundBudget = <A, E>(effect: Effect.Effect<A, E>, milliseconds: number, failure: ConnectionLifecycleFailure | (() => ConnectionLifecycleFailure)): Effect.Effect<A, E | ConnectionLifecycleFailure> =>
        Effect.raceFirst(
          effect,
          Effect.callback<never, ConnectionLifecycleFailure>((resume) => {
            const cancel = scheduleForegroundDeadline(platform.clock, milliseconds, () => resume(Effect.fail(typeof failure === "function" ? failure() : failure)));
            return Effect.sync(cancel);
          }),
        );
      const toPromise = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromiseWith(context)(effect);
      const publish = (): Effect.Effect<void> =>
        Effect.sync(() => ({ previous: SubscriptionRef.getUnsafe(snapshotRef), snapshot: snapshotFor(model, access.currentUnsafe()) })).pipe(
          Effect.tap(({ snapshot }) => SubscriptionRef.set(snapshotRef, snapshot)),
          Effect.tap(({ previous, snapshot }) =>
            Effect.sync(() => {
              const ports = portsFor(model);
              if (
                ![
                  ports?.sync === emittedPorts?.sync,
                  ports?.media === emittedPorts?.media,
                  ["healthy", "unresponsive"].includes(previous.connection.sync) === ["healthy", "unresponsive"].includes(snapshot.connection.sync),
                  (previous.connection.media === "healthy") === (snapshot.connection.media === "healthy"),
                ].every(Boolean)
              ) {
                emittedPorts = ports;
                notifyObservers(portListeners, ports);
              }
            }),
          ),
          Effect.asVoid,
          Effect.tap(() => Effect.sync(() => notifyObservers(listeners))),
        );
      const transition = (state: ConnectionState): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (model.state === state) return;
          const from = model.state;
          model.state = state;
          if (telemetry && (state === "left" || state === "failed")) telemetry.obs.fact("client.call_ended", { client_session_id: telemetry.clientSessionId, ...leaveCause.ended(callEndReason(from, state, model)) });
          diagnostics.record({ event: "state_changed", state, epoch: model.epoch, ...leaveCause.of(state) });
          // An ended Episode takes no more records, so its last state closes the source: a participant can sit on the end
          // screen and close the tab, and a source closed only by the page or client going away would stay open.
          if (state === "left" && model.episodeEndConfirmed) void telemetry?.dispose();
          else if (state === "left" || state === "failed") void telemetry?.flush();
          yield* publish();
        });
      const enqueue = <A, E>(effect: Effect.Effect<A, E>, join = false): Effect.Effect<A, E> =>
        Effect.gen(function* () {
          if (model.closed) return yield* Effect.fail(lifecycleFailure("invalid_state", false, "The Connection scope is closed. Rejoin the call.")) as Effect.Effect<never, E>;
          const deferred = yield* Deferred.make<A, E>();
          yield* Queue.offer(queue, { effect, deferred, join } as Work);
          return yield* Deferred.await(deferred);
        });
      const enqueueBackground = (effect: Effect.Effect<unknown, unknown>) => {
        void Effect.runForkWith(context)(enqueue(effect).pipe(Effect.ignore));
      };
      const stopRefresh = (): Effect.Effect<void> =>
        Effect.suspend(() => {
          const fiber = model.refreshFiber;
          model.refreshFiber = null;
          return fiber ? Fiber.interrupt(fiber) : Effect.void;
        });
      const stopRecovery = (): Effect.Effect<void> =>
        Effect.suspend(() => {
          const fiber = model.recoveryFiber;
          model.recoveryFiber = null;
          model.recoveryQueued = null;
          outage.end();
          return fiber ? Fiber.interrupt(fiber) : Effect.void;
        });
      const scheduleRefresh = (delay?: number): Effect.Effect<void> =>
        Effect.gen(function* () {
          yield* stopRefresh();
          if (!active(model)) return;
          const milliseconds = delay ?? (yield* access.millisecondsUntilRefresh) ?? 0;
          const scope = model.activeScope;
          if (!scope) return;
          model.refreshFiber = yield* Effect.forkIn(Effect.sleep(Math.max(0, milliseconds)).pipe(Effect.andThen(enqueue(refreshAccess())), Effect.ignore), scope);
        });
      const refreshAccess = (): Effect.Effect<void> =>
        Effect.gen(function* () {
          const scope = model.activeScope;
          if (!active(model) || !scope || model.refreshInFlight) return;
          const epoch = model.epoch;
          model.refreshInFlight = true;
          yield* Effect.forkIn(
            access.ensureFresh("scheduled_refresh").pipe(
              Effect.match({ onSuccess: () => null, onFailure: (cause) => cause }),
              Effect.flatMap((failure) =>
                enqueue(
                  Effect.gen(function* () {
                    if (model.epoch !== epoch || !active(model)) return;
                    model.refreshInFlight = false;
                    if (failure) {
                      diagnostics.record({ event: "access_refresh_failed", state: model.state, epoch, code: failure.code === "access.invalid" ? "invalid_access" : "access_unavailable" });
                      if (failure.code === "access.invalid") return yield* failForSnapshot(accessFailure(failure));
                      model.refreshFailures = Math.min(model.refreshFailures + 1, 5);
                      const expiresIn = yield* access.millisecondsUntilExpiry;
                      if (expiresIn !== null && expiresIn <= 0) return yield* failForSnapshot(lifecycleFailure("access_unavailable", true, "Your access expired before it could be renewed. Check your network and rejoin.", failure));
                      const retryIn = Math.min(BACKGROUND_RETRY_MAX_MS, REFRESH_RETRY_MS * 2 ** (model.refreshFailures - 1));
                      yield* scheduleRefresh(expiresIn === null ? retryIn : Math.min(retryIn, expiresIn));
                      return;
                    }
                    model.refreshFailures = 0;
                    diagnostics.record({ event: "access_refreshed", state: model.state, epoch });
                    yield* publish();
                    yield* scheduleRefresh();
                  }),
                ),
              ),
              Effect.ignore,
            ),
            scope,
          );
        });
      const stopPorts = (): Effect.Effect<void> =>
        Effect.gen(function* () {
          yield* stopRefresh();
          const scope = model.activeScope;
          model.activeScope = null;
          model.refreshFailures = 0;
          model.refreshInFlight = false;
          mediaAttempt.expiresAt = null;
          model.sync = null;
          model.media = null;
          model.syncSnapshot = null;
          model.syncNoticeUnresponsive = false;
          model.mediaSnapshot = mediaState.observe(null);
          model.recoveryQueued = null;
          model.recoveryFiber = null;
          yield* publish();
          if (scope) yield* Scope.close(scope, Exit.void);
          yield* access.clear;
          yield* publish();
        });
      /** Replaces the previous binding in `slot`; `attach` subscribes and returns the release. The release runs once, on scope close or replacement. */
      const bindResource = (scope: Scope.Closeable, slot: "syncBindingCleanup" | "mediaBindingCleanup", attach: () => () => void): Effect.Effect<void> => {
        model[slot]?.();
        const release = attach();
        let cleaned = false;
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          release();
          if (model[slot] === cleanup) model[slot] = null;
        };
        model[slot] = cleanup;
        return Scope.addFinalizer(scope, Effect.sync(cleanup));
      };
      const bindSync = (scope: Scope.Closeable, sync: ConnectionSyncClient): Effect.Effect<void> =>
        bindResource(scope, "syncBindingCleanup", () => {
          model.syncNoticeUnresponsive = false;
          let latestSnapshot: V1EpisodeSnapshot | null = null;
          let observedDialTimeouts = 0;
          let observedConnectFailure: V1EpisodeSnapshot["connection"]["connectFailure"];
          let snapshotQueued = false;
          const recordSyncDiagnostics = (snapshot: V1EpisodeSnapshot) => {
            if (sync !== model.sync) return;
            const failure = snapshot.connection.connectFailure;
            if (failure && failure !== observedConnectFailure) {
              observedConnectFailure = failure;
              diagnostics.record({ event: "sync_connect_failed", state: model.state, epoch: model.epoch, code: syncConnectFailureCode(failure), sync: failure });
            }
            const count = snapshot.connection.dialTimeoutCount ?? 0;
            if (count > observedDialTimeouts) {
              observedDialTimeouts = count;
              // The timed-out socket's own diagnostic carries its attempt and host; the count stands in only without one.
              diagnostics.record({ event: "sync_dial_timeout", state: model.state, epoch: model.epoch, ...(failure ? { sync: failure } : { attempt: count }) });
            }
          };
          const unsubscribe = sync.subscribe((snapshot) => {
            recordSyncDiagnostics(snapshot);
            if (sync === model.sync && snapshot.connection.phase === "live") {
              const notice = snapshot.connection.health === "recovering";
              if (notice !== model.syncNoticeUnresponsive) {
                model.syncNoticeUnresponsive = notice;
                void Effect.runForkWith(context)(publish());
              }
            }
            latestSnapshot = snapshot;
            if (snapshotQueued) return;
            snapshotQueued = true;
            enqueueBackground(
              Effect.suspend(() => {
                snapshotQueued = false;
                const current = latestSnapshot;
                latestSnapshot = null;
                return current ? handleSyncSnapshot(sync, current) : Effect.void;
              }),
            );
          });
          return () => {
            unsubscribe();
            sync.stop();
          };
        });
      const bindMedia = (scope: Scope.Closeable, media: ConnectionMediaClient): Effect.Effect<void> =>
        bindResource(scope, "mediaBindingCleanup", () => {
          const unsubscribe = media.subscribe(() => enqueueBackground(handleMediaSnapshot(media, mediaState.observe(media.getSnapshot()))));
          return () => {
            unsubscribe();
            media.stop();
          };
        });
      const bindPorts = (scope: Scope.Closeable): Effect.Effect<void> =>
        Effect.gen(function* () {
          const sync = model.sync!;
          const media = model.media!;
          yield* bindSync(scope, sync);
          yield* bindMedia(scope, media);
          yield* handleMediaSnapshot(media, media.getSnapshot());
        });
      const waitForSyncLive = (sync: ConnectionSyncClient, timeoutMs: number): Effect.Effect<void, ConnectionLifecycleFailure> =>
        Effect.callback<void, ConnectionLifecycleFailure>((resume) => {
          const observe = (snapshot: V1EpisodeSnapshot) => {
            if (episodeEnded(snapshot)) resume(Effect.fail(episodeEndedFailure()));
            else if (snapshot.connection.phase === "live") resume(Effect.void);
            else if (snapshot.connection.phase === "terminal") resume(Effect.fail(syncTerminalFailure(snapshot)));
            else if (snapshot.connection.phase === "stopped") resume(Effect.fail(lifecycleFailure("sync_start_failed", true, "Sync stopped before becoming live")));
          };
          const unsubscribe = sync.subscribe(observe);
          observe(sync.getSnapshot());
          return Effect.sync(unsubscribe);
        }).pipe((effect) => withinForegroundBudget(effect, timeoutMs, () => syncStartupFailure(sync.getSnapshot())));
      const trace = <A, E>(step: Exclude<ConnectionJoinTraceStep, "join">, effect: Effect.Effect<A, E>): Effect.Effect<A, E> => {
        const span = diagnostics.startSpan({ step, state: model.state, epoch: model.epoch });
        return effect.pipe(
          Effect.tap(() => Effect.sync(() => span.end({ state: model.state, epoch: model.epoch, outcome: "succeeded" }))),
          Effect.tapError((cause) =>
            Effect.sync(() => {
              const media = step === "acquire_initial_media" || step === "create_media_client" || step === "start_media" ? { ...classifyMediaFailure(cause, step === "acquire_initial_media" ? "local_capture" : "peer_connection"), ...grantedMedia() } : undefined;
              if (media) mediaFailure = media;
              span.end({ state: model.state, epoch: model.epoch, outcome: "failed", code: failureFromCause(cause, "internal_error", "Connection step failed").code, ...(media ? { media } : {}) });
            }),
          ),
        );
      };
      const makeMediaClient = (grant: ParsedAccessGrant): ConnectionMediaClient => {
        const media: ConnectionMediaClient = platform.createMediaClient({
          access: grant,
          credential: () => toPromise(access.getMediaToken()),
          refreshCredential: () => toPromise(access.refresh("access_retry", false).pipe(Effect.map((fresh) => fresh.media.token))),
          // Leave stops the local tracks and the server withdraws the publications, which the media layer reads
          // as a lost connection. A refresh then would race the server's own Leave and replace a connection
          // that is about to go.
          replaceMediaConnection: (observedConnectionId) =>
            model.closed || model.state === "leaving" || model.state === "left"
              ? Promise.reject(lifecycleFailure("invalid_state", false, "The media connection is not replaced while leaving"))
              : toPromise(access.replaceMedia(observedConnectionId)).then(({ access: replacement }) => {
                  if (media === model.media) mediaAttempt.expiresAt = platform.clock.now() + MEDIA_RECOVERY_TIMEOUT_MS;
                  return replacement.media;
                }),
          onTransportDiagnostic,
          onTransportPath,
          traceparent: telemetry?.traceparent,
          telemetry,
          onFailure: (cause, binding = grant.media.clientPayload.connectionId) => enqueueBackground(handleMediaFailure(media, cause, binding)),
          onScreenEnded: () => enqueueBackground(notifyScreenEnded()),
        });
        return media;
      };
      const makeSyncClient = (grant: ParsedAccessGrant, media: ConnectionMediaClient): ConnectionSyncClient => platform.createSyncClient({ access: grant, token: () => toPromise(access.getSyncToken()), media, onTransportDiagnostic, onTransportPath, traceparent: telemetry?.traceparent, telemetry });
      const confirmSyncEntry = (sync: ConnectionSyncClient): Effect.Effect<void, ConnectionLifecycleFailure> => {
        const confirmEntered = sync.confirmEntered?.bind(sync);
        return confirmEntered ? trace("confirm_entered", foreign(confirmEntered, "sync_start_failed", "Entry could not be confirmed")) : Effect.void;
      };
      const startMedia = (media: ConnectionMediaClient, capture: InitialCapture) =>
        trace(
          "start_media",
          (model.startInitialMedia ? model.startInitialMedia(media, capture) : Effect.flatMap(capture.result, ({ stream }) => Effect.tryPromise({ try: () => media.start(stream), catch: (cause) => cause }))).pipe(
            Effect.mapError((cause) =>
              sfuAccessRejected(cause)
                ? lifecycleFailure("invalid_access", false, "Media access was rejected. Another tab or device may be using it. Rejoin explicitly to request access again.", cause)
                : model.startInitialMedia
                  ? lifecycleFailure("media_start_failed", true, "The media layer could not start", cause)
                  : failureFromCause(cause, "media_start_failed", "The media layer could not start"),
            ),
          ),
        );
      const startSync = (sync: ConnectionSyncClient) =>
        trace(
          "start_sync",
          foreign(() => sync.start(), "sync_start_failed", "The sync layer could not start").pipe(
            Effect.mapError((failure) => (sync.getSnapshot().connection.connectFailure ? syncStartupFailure(sync.getSnapshot()) : failure)),
            Effect.andThen(trace("wait_for_sync_live", waitForSyncLive(sync, boundedInteger(options.syncStartupTimeoutMs, SYNC_STARTUP_TIMEOUT_MS, 1, 60000)))),
          ),
        );
      const endFailedJoin = (lostSeat: boolean): Effect.Effect<void> => {
        if (lostSeat) Object.assign(model, { failure: null, timedOut: true }); // a refused rejoin ends where a lost seat ends
        return transition(lostSeat ? "left" : "failed");
      };
      const failJoin = (cause: unknown, span: ReturnType<typeof diagnostics.startSpan>, retried: boolean, lostSeat: boolean): Effect.Effect<void, ConnectionLifecycleFailure> =>
        Effect.gen(function* () {
          if (initialCapture) yield* initialCapture.abandon;
          yield* releaseLocalTracks(platform.mediaDevices, liveTracks(initialCapture?.settled()?.stream));
          const originalFailure = failureFromCause(cause, "internal_error", "The Connection could not start");
          const failure = yield* resolveMediaRejection(originalFailure);
          if (failure.code === "episode_ended" && needsEpisodeCheck(originalFailure)) {
            span.end({ state: model.state, epoch: model.epoch, outcome: "cancelled", code: "episode_ended" });
            yield* finishEpisodeEnded();
            return;
          }
          model.failure = toFailure(failure);
          if (model.joinCancelled) {
            span.end({ state: model.state, epoch: model.epoch, outcome: "cancelled", code: "invalid_state" });
            return yield* Effect.fail(joinCancelledFailure());
          }
          span.end({ state: model.state, epoch: model.epoch, outcome: "failed", code: failure.code });
          const retry = !retried && failure.code === "invalid_access" && !sfuAccessRejected(failure.cause);
          if (!retry) yield* recordFailure(failure);
          model.admissionCleanupConfirmed = yield* cancelPendingAdmission();
          yield* stopPorts();
          if (retry) return yield* performJoin(model.admissionCleanupConfirmed ? "join" : "access_retry", true, lostSeat);
          yield* endFailedJoin(lostSeat);
          return yield* Effect.fail(failure);
        });
      const refusedInCall = (epoch: number, failure: ConnectionLifecycleFailure): Effect.Effect<void> => {
        if (model.epoch !== epoch || !active(model)) return Effect.void;
        model.failure = toFailure(failure);
        return publish();
      };
      const performJoin = (reason: "join" | "access_retry" = "join", retried = false, lostSeat = false): Effect.Effect<void, ConnectionLifecycleFailure> =>
        Effect.gen(function* () {
          if (model.state === "live") return;
          if (model.state === "leaving" || model.closed) return yield* Effect.fail(lifecycleFailure("invalid_state", false, "Cannot join an inactive Connection"));
          if (lostSeat && model.joinCancelled) return yield* Effect.fail(joinCancelledFailure()); // Leave won; stay where it put the call
          model.epoch += 1;
          pendingEpisodeEnd = null;
          rejectionCheck = null;
          initialCapture = null;
          mediaFailure = undefined;
          model.failure = null;
          model.episodeEndConfirmed = false;
          model.episodeEndReason = undefined;
          model.removedByHost = false;
          model.timedOut = false;
          yield* transition("joining");
          const span = diagnostics.startSpan({ step: "join", state: model.state, epoch: model.epoch });
          const scope = yield* Scope.make("sequential");
          model.activeScope = scope;
          const acquire = trace("acquire_initial_media", acquireInitialMedia(model.initialMedia, model.initialMediaIntent?.() ?? model.intent, platform.mediaDevices, telemetry));
          const capture = yield* startInitialCapture(scope, model.joinCancelled ? Effect.fail(joinCancelledFailure()) : acquire);
          initialCapture = capture;
          const { epoch } = model;
          const connect = Effect.gen(function* () {
            if (retried) recordAccessRetry();
            const grant = yield* trace("access_initialize", waitingForRoom(reason === "access_retry" ? access.initializeAfterRejection() : access.initialize(reason), model, publish));
            model.admissionCleanupConfirmed = false;
            const media = yield* trace("create_media_client", Effect.try({ try: () => makeMediaClient(grant), catch: startFailure("media_start_failed", "The media layer could not start") }));
            model.media = media;
            const sync = yield* trace("create_sync_client", Effect.try({ try: () => makeSyncClient(grant, media), catch: startFailure("sync_start_failed", "The sync layer could not start") }));
            model.sync = sync;
            yield* bindPorts(scope);
            yield* Effect.all([startMedia(media, capture), startSync(sync)], { concurrency: "unbounded", discard: true });
            if (model.joinCancelled) return yield* Effect.fail(joinCancelledFailure());
            yield* confirmSyncEntry(sync);
          });
          yield* besideCapture(capture, connect).pipe(
            Effect.matchEffect({
              onFailure: (cause) => failJoin(cause, span, retried, lostSeat),
              onSuccess: () =>
                Effect.gen(function* () {
                  readSnapshots();
                  const warning = yield* captureWarning(scope, capture, (late) => enqueueBackground(Effect.suspend(() => refusedInCall(epoch, late))));
                  model.failure = warning ? toFailure(warning) : null;
                  yield* transition("live");
                  if (model.mediaSnapshot?.connection.phase !== "live") yield* recover("media");
                  yield* scheduleRefresh();
                  span.end({ state: model.state, epoch: model.epoch, outcome: "succeeded" });
                }),
            }),
          );
        });
      const performLeave = (initiator: LeaveInitiator): Effect.Effect<void, ConnectionLifecycleFailure> =>
        Effect.gen(function* performLeaveEffect() {
          if (model.state === "idle") return;
          if (model.state === "left") {
            if (model.failure) return yield* Effect.fail(lifecycleFailure("leave_unconfirmed", false, model.failure.message));
            return;
          }
          leaveCause.note(initiator);
          if (initialCapture) yield* initialCapture.abandon;
          yield* releaseLocalTracks(platform.mediaDevices, localTracksOf(model));
          yield* transition("leaving");
          yield* stopRecovery();
          const confirmed = yield* leaveIsConfirmed();
          yield* stopPorts();
          model.failure = confirmed ? null : toFailure(lifecycleFailure("leave_unconfirmed", false, "The Episode left locally without a durable Leave acknowledgement"));
          diagnostics.record({ event: confirmed ? "cleanup_completed" : "cleanup_unconfirmed", state: model.state, epoch: model.epoch, ...(confirmed ? {} : { code: "leave_unconfirmed" }) });
          yield* transition("left");
          if (!confirmed) return yield* Effect.fail(lifecycleFailure("leave_unconfirmed", false, "The Episode left locally without a durable Leave acknowledgement"));
        });
      const cancelPendingAdmission = (): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          const grant = access.currentUnsafe();
          if (!grant) return model.admissionCleanupConfirmed;
          const cancel = platform.cancelPendingAdmission;
          if (!cancel) return false;
          const result = yield* Effect.exit(
            Effect.tryPromise({
              try: (signal) => cancel(grant, signal),
              catch: (cause) => lifecycleFailure("internal_error", true, "Admission cancellation failed", cause),
            }).pipe(Effect.timeout(3000)),
          );
          return result._tag === "Success" && result.value;
        });
      const leaveIsConfirmed = (): Effect.Effect<boolean> =>
        Effect.gen(function* leaveIsConfirmedEffect() {
          const sync = model.sync;
          if (model.episodeEndConfirmed) return true;
          if (sync && (sync.getSnapshot().connection.phase === "live" || sync.getSnapshot().control !== null)) {
            const leave = foreign(() => sync.leave()).pipe(Effect.timeout(LEAVE_TIMEOUT_MS));
            if ((yield* Effect.exit(leave))._tag === "Success") return true;
          }
          return yield* cancelPendingAdmission();
        });
      const recordAccessRetry = () => diagnostics.record({ event: "access_retry", state: model.state, epoch: model.epoch });
      const publishFreshAccess = (): Effect.Effect<void> =>
        enqueue(
          Effect.gen(function* () {
            if (!active(model)) return;
            diagnostics.record({ event: "access_refreshed", state: model.state, epoch: model.epoch });
            yield* publish();
            yield* scheduleRefresh();
          }),
        );
      const requireOpen = Effect.suspend(() => (model.closed ? Effect.fail(lifecycleFailure("invalid_state", false, "The Connection scope is closed. Rejoin the call.")) : Effect.void));
      const withFreshAccess = <A, E>(operation: () => Effect.Effect<A, E>): Effect.Effect<A, ConnectionLifecycleFailure | E> =>
        Effect.gen(function* () {
          yield* requireOpen;
          if (yield* access.requiresRefresh) {
            yield* requireOpen;
            yield* access.ensureFresh("scheduled_refresh").pipe(Effect.mapError(accessFailure));
            yield* publishFreshAccess();
          }
          const run = requireOpen.pipe(
            Effect.andThen(Effect.suspend(operation)),
            Effect.flatMap((value) => requireOpen.pipe(Effect.as(value))),
          );
          return yield* run.pipe(
            Effect.matchEffect({
              onSuccess: Effect.succeed,
              onFailure: (cause) => {
                if (!accessRejected(cause)) return Effect.fail(cause);
                return requireOpen.pipe(
                  Effect.tap(() => Effect.sync(recordAccessRetry)),
                  Effect.andThen(access.refreshAfterRejection()),
                  Effect.mapError((failure) => (failure instanceof ConnectionAccessFailure ? accessFailure(failure) : failure)),
                  Effect.andThen(publishFreshAccess()),
                  Effect.andThen(run),
                );
              },
            }),
          );
        });

      const phaseOf = (kind: RecoveryKind) => (kind === "sync" ? model.sync : model.media)?.getSnapshot().connection.phase;
      const recover = (kind: RecoveryKind): Effect.Effect<void> =>
        Effect.gen(function* () {
          const scope = model.activeScope;
          if (!active(model) || !scope) return;
          if (model.recoveryQueued !== null) {
            if (kind === "sync") model.recoveryQueued = kind;
            yield* publish();
            return;
          }
          model.recoveryQueued = kind;
          outage.begin();
          const phase = phaseOf(kind);
          if (phase === "terminal" || phase === "failed") yield* transition("reconnecting");
          model.recoveryFiber = yield* Effect.forkIn(recoverInBackground(kind, model.epoch), scope);
        });
      const recoverInBackground = (kind: RecoveryKind, epoch: number): Effect.Effect<void> =>
        Effect.gen(function* () {
          yield* Effect.sleep(RECONNECT_GRACE_MS);
          if (phaseOf(kind) === "live") {
            enqueueBackground(finishRecovery(0, epoch, kind));
            return;
          }
          yield* enqueue(Effect.suspend(() => (model.epoch === epoch && active(model) ? transition("reconnecting") : Effect.void)));
          let cycle = 0;
          const syncAttempt: SyncRecoveryAttempt = { client: null, expiresAt: null, started: true };
          while (model.epoch === epoch && active(model)) {
            const plan = yield* recoveryPlan(model.recoveryQueued ?? kind);
            let attempts = 0;
            const outcome = yield* attemptRecovery(plan, mediaAttempt, syncAttempt, () => attempts++).pipe(
              Effect.match({
                onSuccess: (attempt) => ({ attempt, failure: null }),
                onFailure: (failure) => ({ attempt: null, failure }),
              }),
            );
            if (outcome.failure) {
              const failure = outcome.failure;
              enqueueBackground(Effect.suspend(() => (model.epoch === epoch && active(model) ? failForSnapshot(failure) : Effect.void)));
              return;
            }
            if (outcome.attempt !== null) {
              enqueueBackground(finishRecovery(outcome.attempt, epoch, plan.kind));
              return;
            }
            yield* enqueue(yield* recoveryEnd(plan, epoch, attempts));
            if (model.recoveryQueued !== plan.kind) continue;
            const delay = Math.min(BACKGROUND_RETRY_MAX_MS, 250 * 2 ** cycle);
            cycle = Math.min(cycle + 1, 8);
            yield* Effect.race(Effect.sleep(delay * (0.5 + Math.random() * 0.5)), waitForTransportChange(plan.kind));
          }
        });
      /** Sync that could not reconnect may be gone because the Episode ended (a time limit, or the host): one status read, off the queue, ends that call as ended, not "Connection lost". */
      const recoveryEnd = (plan: RecoveryPlan, epoch: number, attempts: number): Effect.Effect<Effect.Effect<void>> =>
        Effect.suspend(() => (plan.kind === "sync" ? episodeEndedNow(episodeHasEnded, access.currentUnsafe(), platform.getEpisodeStatus) : Effect.succeed(false))).pipe(
          Effect.map((ended) => (ended ? Effect.suspend(() => (model.epoch === epoch && active(model) ? finishEpisodeEnded() : Effect.void)) : recoveryExhausted(plan, epoch, attempts))),
        );
      const recoveryExhausted = (plan: RecoveryPlan, epoch: number, attempts: number): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (model.epoch !== epoch || !active(model)) return;
          if (plan.kind === "sync" && model.sync?.getSnapshot().connection.phase === "live") {
            model.recoveryQueued = "media";
            return;
          }
          const code = plan.kind === "media" ? "media_recovery_exhausted" : "sync_recovery_exhausted";
          const transport = model.sync?.getSnapshot().connection.recoveryDiagnostic ?? null;
          diagnostics.recordRecoveryExhausted({ state: model.state, epoch, code, attempts, transport, media: mediaFailure, grantedMedia: grantedMedia() });
          if (plan.kind === "sync") {
            yield* failForSnapshot(lifecycleFailure(code, true, "Connection lost. Rejoin to continue."));
            return;
          }
          model.failure = toFailure(lifecycleFailure(code, true, "Connection interrupted. Reconnecting in the background."));
          yield* publish();
        });
      const recoveryPlan = (kind: RecoveryKind): Effect.Effect<RecoveryPlan> =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => ({
            kind,
            deadline: now + boundedInteger(options.recovery?.budgetMs, kind === "sync" ? SEAT_HOLD_MS : MEDIA_RECOVERY_TIMEOUT_MS, 1, SEAT_HOLD_MS),
            attempts: kind === "sync" ? boundedInteger(options.recovery?.maxAttempts, MAX_RECOVERY_ATTEMPTS, 1, 10) : null,
            delays: options.recovery?.backoffMs?.length ? options.recovery.backoffMs : kind === "media" ? [1000, 2000, 4000, 6000] : [250, 500, 1000, 2000],
          })),
        );
      const attemptRecovery = (plan: RecoveryPlan, mediaAttempt: MediaRecoveryAttempt, syncAttempt: SyncRecoveryAttempt, onAttempt: () => void): Effect.Effect<number | null, ConnectionLifecycleFailure> =>
        Effect.gen(function* () {
          for (let attempt = 1; plan.attempts === null || attempt <= plan.attempts; attempt += 1) {
            const remaining = plan.deadline - (yield* Clock.currentTimeMillis);
            if (remaining <= 0) return null;
            onAttempt();
            diagnostics.record({ event: "recovery_attempt", state: model.state, epoch: model.epoch, attempt, mechanism: plan.kind === "sync" ? "sync_reconnect" : "media_reconnect" });
            const failure = yield* recoveryOperation(mediaAttempt, syncAttempt).pipe(
              (effect) => withinForegroundBudget(effect, remaining, lifecycleFailure("sync_start_failed", true, "Connection recovery is still waiting for the transport")),
              Effect.match({ onSuccess: () => null, onFailure: (cause) => cause }),
            );
            if (failure === null) return attempt;
            if (!failure.recoverable) return yield* Effect.fail(failure);
            if (plan.attempts === null || attempt < plan.attempts) {
              const remaining = Math.max(0, plan.deadline - (yield* Clock.currentTimeMillis));
              yield* Effect.sleep(Math.min(recoveryDelay(plan, attempt), remaining));
            }
          }
          return null;
        });
      const recoveryOperation = (mediaAttempt: MediaRecoveryAttempt, syncAttempt: SyncRecoveryAttempt): Effect.Effect<void, ConnectionLifecycleFailure> =>
        Effect.gen(function* () {
          const results = yield* Effect.all(
            [recoverSync(syncAttempt), recoverMedia(mediaAttempt)].map((effect) => effect.pipe(Effect.matchEffect({ onSuccess: () => Effect.succeed(null), onFailure: (failure) => (failure.recoverable ? Effect.succeed(failure) : Effect.fail(failure)) }))),
            { concurrency: "unbounded" },
          );
          const failure = results.find((failure) => failure !== null);
          if (failure) return yield* Effect.fail(failure);
        });
      const recoveryDelay = (plan: RecoveryPlan, attempt: number): number => {
        const delay = plan.delays[Math.min(attempt - 1, plan.delays.length - 1)] ?? 0;
        const finiteDelay = Number.isFinite(delay) ? Math.max(0, delay) : 0;
        const mediaMinimum = [1000, 2000, 4000][attempt - 1] ?? 6000;
        // Sync drops every client at once, so its retries spread ±30% instead of redialing in lockstep.
        return plan.kind === "media" ? Math.min(6000, Math.max(mediaMinimum, finiteDelay)) : finiteDelay * (0.7 + 0.6 * Math.random());
      };
      const mediaState = createMediaStateReporter(onTransportDiagnostic);
      const readSnapshots = () => {
        model.syncSnapshot = model.sync?.getSnapshot() ?? null;
        model.mediaSnapshot = mediaState.observe(model.media?.getSnapshot() ?? null);
      };
      const waitForRecoveredSync = (sync: ConnectionSyncClient) => waitForSyncLive(sync, boundedInteger(options.recovery?.budgetMs, SEAT_HOLD_MS, 1, SEAT_HOLD_MS));
      const finishRecovery = (attempt: number, epoch: number, kind: RecoveryKind): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (model.epoch !== epoch || !active(model)) return;
          mediaFailure = undefined;
          model.recoveryQueued = null;
          readSnapshots();
          model.failure = null;
          if (model.syncSnapshot?.connection.phase !== "live") return yield* recover("sync");
          if (model.mediaSnapshot?.connection.phase !== "live") return yield* recover("media");
          mediaAttempt.expiresAt = null;
          diagnostics.record({ event: "recovery_succeeded", state: model.state, epoch, attempt, mechanism: kind === "sync" ? "sync_reconnect" : "media_reconnect", outageMs: outage.end() });
          yield* transition("live");
          yield* publish();
          yield* scheduleRefresh();
        });
      const waitForTransportChange = (kind: RecoveryKind): Effect.Effect<void> =>
        Effect.callback((resume) => {
          const sync = model.sync;
          const media = model.media;
          const syncPhase = sync?.getSnapshot().connection.phase;
          const mediaPhase = media?.getSnapshot().connection.phase;
          const observe = () => {
            if (model.recoveryQueued !== kind || model.sync !== sync || model.media !== media || model.sync?.getSnapshot().connection.phase !== syncPhase || model.media?.getSnapshot().connection.phase !== mediaPhase || (syncPhase === "live" && mediaPhase === "live")) resume(Effect.void);
          };
          listeners.add(observe);
          const unsubscribeSync = sync?.subscribe(observe);
          const unsubscribeMedia = media?.subscribe(observe);
          observe();
          return Effect.sync(() => {
            listeners.delete(observe);
            unsubscribeSync?.();
            unsubscribeMedia?.();
          });
        });
      const waitForMediaLive = (media: ConnectionMediaClient): Effect.Effect<void, ConnectionLifecycleFailure> =>
        Effect.callback((resume) => {
          const observe = () => {
            const snapshot = media.getSnapshot();
            if (snapshot.connection.phase === "live") resume(Effect.void);
            else if (snapshot.connection.phase === "failed") resume(Effect.fail(lifecycleFailure("media_start_failed", snapshot.failure?.recoverable ?? true, "Media transport needs recovery")));
          };
          const unsubscribe = media.subscribe(observe);
          observe();
          return Effect.sync(unsubscribe);
        });
      const recoverMedia = (attempt: MediaRecoveryAttempt): Effect.Effect<void, ConnectionLifecycleFailure> =>
        Effect.gen(function* () {
          const media = model.media;
          if (!media) return yield* Effect.fail(lifecycleFailure("invalid_state", false, "Media recovery requires active ports"));
          if (media.getSnapshot().connection.phase === "live") {
            attempt.expiresAt = null;
            return;
          }
          if (media.getSnapshot().connection.phase === "recovering") {
            const now = yield* Clock.currentTimeMillis;
            attempt.expiresAt = recoveryExpiry(attempt.expiresAt ?? now + MEDIA_RECOVERY_TIMEOUT_MS, now);
            if (now < attempt.expiresAt) return yield* waitForMediaLive(media);
          }
          const replacement = yield* access.replaceMedia().pipe(Effect.mapError(accessFailure));
          // The caller that created this binding adopts it. Restarting the media client on it again would rebuild a connection it already negotiates.
          if (!replacement.created) return yield* Effect.fail(lifecycleFailure("media_start_failed", true, "Another caller replaced the media connection and is recovering on it"));
          const grant = replacement.access;
          attempt.expiresAt = (yield* Clock.currentTimeMillis) + MEDIA_RECOVERY_TIMEOUT_MS;
          yield* foreign(() => media.restart(grant.media), "media_start_failed", "Media transport could not restart");
          yield* waitForMediaLive(media);
        }).pipe(
          Effect.tapError((cause) =>
            Effect.sync(() => {
              const step = cause.code === "access_unavailable" || cause.code === "invalid_access" ? "access_refresh" : "peer_connection";
              const snapshotDiagnostic = cause.cause === undefined && step === "peer_connection" ? model.media?.getSnapshot().failure?.diagnostic : undefined;
              mediaFailure = { ...(snapshotDiagnostic ?? classifyMediaFailure(cause, step)), ...grantedMedia() };
            }),
          ),
          Effect.tap(() =>
            Effect.sync(() => {
              mediaFailure = undefined;
            }),
          ),
        );
      /** A foreground return extends a recovery window; a hidden page restarts it from now. */
      const recoveryExpiry = (expiresAt: number, now: number): number => (typeof document !== "undefined" && document.visibilityState === "hidden" ? now + MEDIA_RECOVERY_TIMEOUT_MS : Math.max(expiresAt, foregroundRecoveryDeadline));
      const syncAttemptExpired = (attempt: SyncRecoveryAttempt, sync: ConnectionSyncClient, now: number): boolean => {
        if (attempt.client !== sync) {
          attempt.client = sync;
          attempt.expiresAt = now + MEDIA_RECOVERY_TIMEOUT_MS;
          attempt.started = true;
        }
        attempt.expiresAt = recoveryExpiry(attempt.expiresAt ?? 0, now);
        return now >= attempt.expiresAt && sync.getSnapshot().connection.phase !== "live";
      };
      const syncNeedsReplacement = (snapshot: V1EpisodeSnapshot): Effect.Effect<boolean, ConnectionLifecycleFailure> => {
        if (snapshot.connection.phase === "idle" || snapshot.connection.phase === "stopped") return Effect.succeed(true);
        if (snapshot.connection.phase !== "terminal") return Effect.succeed(false);
        const failure = syncTerminalFailure(snapshot);
        return syncAutoRecoverable(snapshot, failure) ? Effect.succeed(true) : Effect.fail(failure);
      };
      const recoverSync = (attempt: SyncRecoveryAttempt): Effect.Effect<void, ConnectionLifecycleFailure> =>
        Effect.gen(function* () {
          const sync = model.sync;
          if (!sync) return yield* restartSync(attempt);
          const snapshot = sync.getSnapshot();
          const now = yield* Clock.currentTimeMillis;
          if (syncAttemptExpired(attempt, sync, now)) {
            if (!attempt.started || !sync.restartTransport) return yield* restartSync(attempt);
            sync.restartTransport();
            attempt.expiresAt = now + MEDIA_RECOVERY_TIMEOUT_MS;
          }
          if ((attempt.started || snapshot.connection.phase !== "idle") && (yield* syncNeedsReplacement(snapshot))) return yield* restartSync(attempt);
          // V1 Sync owns reconnect and durable receipts; only custom terminal or
          // unsuccessful replacement transports need a new client.
          yield* waitForRecoveredSync(sync);
        });
      const restartSync = (attempt: SyncRecoveryAttempt): Effect.Effect<void, ConnectionLifecycleFailure> =>
        Effect.gen(function* () {
          const epoch = model.epoch;
          yield* access.getSyncToken("sync_recovery").pipe(Effect.mapError(accessFailure));
          const sync = yield* enqueue(
            Effect.gen(function* () {
              const media = model.media;
              const scope = model.activeScope;
              const grant = access.currentUnsafe();
              if (model.epoch !== epoch || !active(model) || !media || !scope || !grant) return yield* Effect.fail(lifecycleFailure("invalid_state", false, "Sync recovery requires active ports"));
              model.syncBindingCleanup?.();
              model.sync = null;
              const sync = yield* Effect.try({ try: () => makeSyncClient(grant, media), catch: (cause) => lifecycleFailure("sync_start_failed", true, "The sync layer could not start", cause) });
              model.sync = sync;
              yield* bindSync(scope, sync);
              return sync;
            }),
          );
          attempt.client = sync;
          attempt.started = false;
          attempt.expiresAt = (yield* Clock.currentTimeMillis) + MEDIA_RECOVERY_TIMEOUT_MS;
          yield* foreign(() =>
            sync.start().then(() => {
              if (sync !== model.sync || model.epoch !== epoch) sync.stop();
              else if (attempt.client === sync) attempt.started = true;
            }),
          ).pipe(
            Effect.andThen(waitForRecoveredSync(sync)),
            Effect.andThen(Effect.suspend(() => (sync === model.sync && model.epoch === epoch && active(model) ? confirmSyncEntry(sync) : Effect.fail(lifecycleFailure("invalid_state", false, "Sync recovery was superseded"))))),
            Effect.tapError(() =>
              enqueue(
                Effect.gen(function* () {
                  if (sync !== model.sync) return;
                  model.syncBindingCleanup?.();
                  model.sync = null;
                  model.syncSnapshot = null;
                  yield* publish();
                }),
              ),
            ),
          );
        });
      const handleSyncSnapshot = (sync: ConnectionSyncClient, snapshot: V1EpisodeSnapshot): Effect.Effect<void> =>
        Effect.gen(function* handleSyncSnapshotEffect() {
          if (!isCurrentSyncSnapshot(sync, snapshot)) return;
          model.syncSnapshot = snapshot;
          if (syncSubjectMismatched(access.currentUnsafe()?.subject ?? null, snapshot)) return yield* failForSnapshot(lifecycleFailure("invalid_access", false, "Sync authenticated a different participant subject"));
          if (yield* settleTerminalSnapshot(snapshot)) return;
          if (syncNeedsRecovery(snapshot)) yield* recover("sync");
          yield* publish();
        });
      /** What a terminal snapshot says about how this seat ended. A seat the server let go while this client was still in the call (nobody pressed Leave) is timed out. */
      const recordSeatEnd = (snapshot: V1EpisodeSnapshot, ended: boolean): boolean => {
        const reason = snapshot.connection.terminalReason;
        const removed = reason === "participant_removed";
        const inactive = reason === "participant_inactive";
        if (inactive && active(model)) model.timedOut = true;
        if (ended) {
          model.episodeEndConfirmed = true;
          model.episodeEndReason = snapshot.control?.endReason;
        }
        if (removed) model.removedByHost = true;
        return ended || removed || inactive;
      };
      const settleTerminalSnapshot = (snapshot: V1EpisodeSnapshot): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          if (snapshot.connection.terminalReason === "participant_inactive" && !episodeEnded(snapshot) && (yield* rejoinLostSeat())) return true;
          if (recordSeatEnd(snapshot, episodeEnded(snapshot))) {
            yield* finishTerminalSnapshot();
            return true;
          }
          if (snapshot.connection.phase !== "terminal") return false;
          const failure = syncTerminalFailure(snapshot);
          if (syncAutoRecoverable(snapshot, failure)) return false;
          yield* failForSnapshot(failure);
          return true;
        });
      const isCurrentSyncSnapshot = (sync: ConnectionSyncClient, snapshot: V1EpisodeSnapshot): boolean => sync === model.sync && snapshot !== model.syncSnapshot;
      const userActed = (): boolean => model.joinCancelled || joinDeferred !== null; // a Leave or a Join is waiting
      const rejoinLostSeat = (): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          const grant = access.currentUnsafe();
          if (!grant || !active(model) || userActed()) return false;
          const lapsed = yield* seatLapsed(platform.getSeatLapsed, grant);
          if (model.closed) return true; // closing has already left
          if (!lapsed || userActed() || !seatRejoins.take(platform.clock.now())) return false; // pressed during the read
          diagnostics.record({ event: "access_retry", state: model.state, epoch: model.epoch, code: "invalid_access" });
          model.epoch += 1; // fences the lost seat's failures that are already queued
          yield* stopPorts();
          yield* transition("reconnecting");
          notifyObservers(seatLostListeners); // before the join captures
          yield* offerJoin(true);
          return true;
        });
      const finishTerminalSnapshot = (): Effect.Effect<void> =>
        Effect.gen(function* () {
          model.failure = null;
          yield* transition("leaving");
          yield* stopPorts();
          yield* transition("left");
        });
      const syncNeedsRecovery = (snapshot: V1EpisodeSnapshot): boolean => active(model) && (snapshot.connection.phase === "connecting" || snapshot.connection.phase === "recovering" || snapshot.connection.phase === "terminal");
      const mediaNeedsRecovery = (snapshot: ConnectionMediaSnapshot): boolean => active(model) && (snapshot.connection.phase === "recovering" || (snapshot.connection.phase === "failed" && snapshot.failure?.recoverable === true));
      const recordFailure = (failure: ConnectionLifecycleFailure): Effect.Effect<void> =>
        Effect.sync(() => {
          diagnostics.record({ event: "connection_failed", state: model.state, epoch: model.epoch, code: failure.code, ...(failure.sync ? { sync: failure.sync } : {}), ...(mediaFailure ? { media: mediaFailure } : {}) });
        });
      const finishEpisodeEnded = (): Effect.Effect<void> =>
        Effect.gen(function* () {
          model.episodeEndConfirmed = true;
          model.syncSnapshot = model.sync?.getSnapshot() ?? model.syncSnapshot;
          model.episodeEndReason = model.syncSnapshot?.control?.endReason;
          yield* finishTerminalSnapshot();
        });
      const episodeHasEnded = () => {
        const snapshot = model.sync?.getSnapshot();
        return model.episodeEndConfirmed || snapshot?.control?.status === "ended" || snapshot?.connection.terminalReason === "episode_ended";
      };
      const stopRejectedMedia = () => {
        model.mediaBindingCleanup?.();
        model.mediaSnapshot = mediaState.observe(model.media?.getSnapshot() ?? null);
      };
      const waitForPendingEpisodeEnd = Effect.suspend(() => (pendingEpisodeEnd ? Deferred.await(pendingEpisodeEnd) : Effect.void));
      const resolveMediaRejection = (failure: ConnectionLifecycleFailure): Effect.Effect<ConnectionLifecycleFailure> => {
        if (!needsEpisodeCheck(failure)) return Effect.succeed(failure);
        if (failure.code === "invalid_access") stopRejectedMedia();
        const epoch = model.epoch;
        const original = access.currentUnsafe();
        if (!original) return Effect.succeed(failure);
        return checkMediaRejection(failure, original, epoch);
      };
      const checkMediaRejection = (failure: ConnectionLifecycleFailure, original: ParsedAccessGrant, epoch: number): Effect.Effect<ConnectionLifecycleFailure> =>
        Effect.gen(function* () {
          let attempt = 0;
          let refreshedAfterAuthRejection = false;
          let rejectedToken: string | null = null;
          while (model.epoch === epoch) {
            yield* waitForPendingEpisodeEnd;
            if (episodeHasEnded()) return episodeEndedFailure();
            const current = access.currentUnsafe();
            const grant = sameBindingCredential(current, original);
            const result = yield* readEpisodeStatus(platform.getEpisodeStatus, grant, rejectedToken);
            yield* waitForPendingEpisodeEnd;
            if (episodeHasEnded() || statusIsEnded(result.status)) return episodeEndedFailure();
            if (result.status === "active" || (yield* refusedByLapsedSeat(statusCredentialsRejected(result.cause), platform.getSeatLapsed, grant))) return failure; // no point waiting on a dead seat
            const error = result.cause;
            if (statusCredentialsRejected(error)) {
              rejectedToken = grant.media.token;
              if (!refreshedAfterAuthRejection) {
                refreshedAfterAuthRejection = true;
                yield* access.refresh("scheduled_refresh", false).pipe(Effect.catch(() => Effect.succeed(null)));
                continue;
              }
            }
            yield* Effect.sleep(episodeStatusRetryDelay(attempt++, error));
          }
          return lifecycleFailure("invalid_state", false, "The connection changed");
        }).pipe(
          Effect.timeout(60000),
          Effect.catch(() => Effect.succeed(episodeHasEnded() ? episodeEndedFailure() : lifecycleFailure("access_unavailable", true, "Could not confirm Episode status. Rejoin to try again."))),
        );
      const commitSnapshotFailure = (failure: ConnectionLifecycleFailure): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (failure.code === "episode_ended") return yield* finishEpisodeEnded();
          if (yield* rejoinLostSeat()) return;
          model.failure = toFailure(failure);
          yield* recordFailure(failure);
          yield* stopPorts();
          yield* transition("failed");
        });
      const failForSnapshot = (failure: ConnectionLifecycleFailure): Effect.Effect<void> => {
        if (!needsEpisodeCheck(failure)) return commitSnapshotFailure(failure);
        if (failure.code === "invalid_access") stopRejectedMedia();
        const scope = model.activeScope;
        const epoch = model.epoch;
        const binding = access.currentUnsafe()?.media.clientPayload.connectionId;
        if (!scope) return Effect.void;
        if (rejectionCheck?.epoch === epoch && rejectionCheck.binding === binding) {
          if (failure.code === "invalid_access") rejectionCheck.failure = failure;
          return publish();
        }
        const check = { epoch, binding, failure };
        rejectionCheck = check;
        // The callback can run while join owns the queue. Fence replacement now.
        const releaseBinding = binding ? Effect.runSync(access.holdMediaBinding(binding)) : Effect.void;
        return Effect.gen(function* () {
          if (model.epoch !== epoch || model.activeScope !== scope) return;
          yield* publish();
          // Keep the lifecycle queue free: Sync's end and local Leave must still
          // run while the authoritative read (or the local End) is in flight.
          yield* Effect.forkIn(
            resolveMediaRejection(failure).pipe(
              Effect.flatMap((resolved) =>
                enqueue(
                  Effect.suspend(() => {
                    if (model.epoch !== epoch || !active(model)) return Effect.void;
                    const finalFailure = resolved === failure ? check.failure : resolved;
                    if (finalFailure === failure && failure.cause instanceof SFUError && failure.cause.options.status === 410) {
                      rejectionCheck = null;
                      return recover("media");
                    }
                    return commitSnapshotFailure(finalFailure);
                  }),
                ),
              ),
              Effect.ensuring(
                Effect.gen(function* () {
                  if (rejectionCheck === check) rejectionCheck = null;
                  if (model.activeScope === scope) yield* releaseBinding;
                }),
              ),
            ),
            scope,
          );
        });
      };
      const handleMediaSnapshot = (media: ConnectionMediaClient, snapshot: ConnectionMediaSnapshot): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (media !== model.media || media.getSnapshot() !== snapshot) return;
          if (snapshot === model.mediaSnapshot) return;
          model.mediaSnapshot = mediaState.observe(snapshot);
          if (mediaNeedsRecovery(snapshot)) yield* recover("media");
          yield* publish();
        });
      const handleMediaFailure = (media: ConnectionMediaClient, cause: unknown, binding: string | undefined): Effect.Effect<void> => {
        if (model.state === "leaving") return Effect.void;
        if (media !== model.media || binding !== access.currentUnsafe()?.media.clientPayload.connectionId) return Effect.void;
        const failure = failureFromCause(cause, "media_start_failed", "Media transport needs recovery");
        if (mediaAccessRejected(cause)) {
          stopRejectedMedia();
          return failForSnapshot(failure);
        }
        if ((cause instanceof SFUError && cause.options.status === 410) || (active(model) && connectionSuperseded(cause))) return failForSnapshot(failure);
        return handleMediaSnapshot(media, media.getSnapshot());
      };
      const applyAutomaticMediaReplacement = (grant: ParsedAccessGrant): Effect.Effect<void> =>
        Effect.gen(function* () {
          const media = model.media;
          const scope = model.activeScope;
          const epoch = model.epoch;
          if (!media || !scope || !active(model)) return;
          mediaAttempt.expiresAt = (yield* Clock.currentTimeMillis) + MEDIA_RECOVERY_TIMEOUT_MS;
          yield* Effect.forkIn(
            foreign(
              () =>
                media.restart(grant.media).then(() => {
                  if (media !== model.media || model.epoch !== epoch) media.stop();
                }),
              "media_start_failed",
              "The media client could not apply a replacement access grant",
            ).pipe(
              (effect) => withinForegroundBudget(effect, MEDIA_RECOVERY_TIMEOUT_MS, lifecycleFailure("media_start_failed", true, "Automatic media replacement did not finish", new SFUError("Automatic media replacement deadline expired", "negotiation_timeout"))),
              Effect.tapError((cause) =>
                Effect.sync(() => {
                  mediaFailure = { ...classifyMediaFailure(cause, "peer_connection"), ...grantedMedia() };
                }),
              ),
              Effect.match({ onSuccess: () => true, onFailure: () => false }),
              Effect.flatMap((restarted) =>
                enqueue(
                  Effect.gen(function* () {
                    if (model.epoch !== epoch || media !== model.media || !active(model)) return;
                    if (!restarted) {
                      yield* recover("media");
                      return;
                    }
                    model.mediaSnapshot = mediaState.observe(media.getSnapshot());
                    yield* publish();
                  }),
                ),
              ),
            ),
            scope,
          );
        });
      const notifyScreenEnded = (): Effect.Effect<void> =>
        Effect.sync(() => {
          if (active(model)) notifyObservers(screenEndedListeners);
        });
      const offerJoin = (lostSeat = false) =>
        Effect.suspend(() => {
          // The latch is set synchronously, so a join() arriving at any later point awaits this attempt instead of starting its own.
          const deferred = (joinDeferred = Deferred.makeUnsafe<void, ConnectionLifecycleFailure>());
          if (!lostSeat) model.joinCancelled = false; // nothing the lifecycle starts may clear a Leave
          return Queue.offer(queue, { effect: performJoin("join", false, lostSeat), deferred, join: true } as Work).pipe(Effect.as(deferred));
        });
      const process = (work: Work): Effect.Effect<void> =>
        work.join
          ? Effect.gen(function* () {
              const attempt = Effect.sync(joinAttempt.begin).pipe(Effect.andThen(work.effect as Effect.Effect<void, ConnectionLifecycleFailure>));
              const fiber = yield* Effect.forkIn(attempt.pipe(Effect.onExit((exit) => Effect.sync(() => joinAttempt.end(exit)))), serviceScope);
              activeJoin = fiber;
              const exit = yield* Effect.exit(Fiber.join(fiber));
              activeJoin = null;
              joinDeferred = null;
              yield* Deferred.done(work.deferred, exit);
            })
          : Deferred.complete(work.deferred, work.effect).pipe(Effect.asVoid);
      yield* Effect.forkScoped(Queue.take(queue).pipe(Effect.flatMap(process), Effect.forever));
      const accessReplacementUnsubscribe = yield* access.subscribeAutomaticMediaReplacement((grant) => enqueueBackground(applyAutomaticMediaReplacement(grant)));
      const foregroundUnsubscribe =
        platform.subscribeForeground?.(() => {
          foregroundRecoveryDeadline = platform.clock.now() + MEDIA_RECOVERY_TIMEOUT_MS;
          enqueueBackground(refreshAccess());
        }) ?? null;
      const screenAwake = screenAwakeWhileInCall(platform.holdScreenAwake);
      const followScreenAwake = () => screenAwake.follow(SubscriptionRef.getUnsafe(snapshotRef).state);
      listeners.add(followScreenAwake);
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          model.closed = true;
          accessReplacementUnsubscribe();
          foregroundUnsubscribe?.();
          listeners.delete(followScreenAwake);
          screenAwake.dispose();
          if (activeJoin) yield* Fiber.interrupt(activeJoin);
          // The teardown records its last events first. Delivery runs on after the finalizer, with keepalive.
          yield* performLeave("close").pipe(Effect.ignore, Effect.ensuring(Effect.sync(() => void telemetry?.dispose())));
        }),
      );
      return {
        snapshotRef,
        changes: SubscriptionRef.changes,
        getSnapshot: () => SubscriptionRef.getUnsafe(snapshotRef),
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        subscribePorts: (listener) => {
          portListeners.add(listener);
          listener(portsFor(model));
          return () => portListeners.delete(listener);
        },
        subscribeScreenEnded: (listener) => {
          screenEndedListeners.add(listener);
          return () => screenEndedListeners.delete(listener);
        },
        subscribeSeatLost: (listener) => {
          seatLostListeners.add(listener);
          return () => seatLostListeners.delete(listener);
        },
        getDiagnostics: () => diagnostics.snapshot(),
        getJoinTrace: () => diagnostics.joinTrace(),
        telemetry,
        setInitialMedia: (provider, intent, start) =>
          Effect.sync(() => {
            model.initialMedia = provider;
            model.startInitialMedia = start ?? null;
            model.initialMediaIntent = intent ?? null;
          }),
        configureJoin: (intent) =>
          Effect.sync(() => {
            if (joinDeferred || model.state === "live") return true; // shared: the join in flight or live keeps its intent
            if (model.state !== "idle" && model.state !== "left" && model.state !== "failed") throw lifecycleFailure("invalid_state", false, `Cannot configure Join while ${model.state}`);
            if (intent.microphone !== undefined) model.intent.microphone = intent.microphone;
            if (intent.camera !== undefined) model.intent.camera = intent.camera;
            return false;
          }),
        getSyncToken: () => access.getSyncToken().pipe(Effect.mapError(accessFailure)),
        confirmEpisodeEnded: Effect.sync(() => {
          model.episodeEndConfirmed = true;
        }),
        runEpisodeEnd: (operation) =>
          Effect.gen(function* () {
            const completed = yield* Deferred.make<void>();
            const epoch = model.epoch;
            pendingEpisodeEnd = completed;
            return yield* operation.pipe(
              Effect.tap(() => Effect.sync(() => void (model.epoch === epoch && (model.episodeEndConfirmed = true)))),
              // The end can stop Sync before it acknowledges the command, which rejects it; the snapshot shows the end, so it succeeded.
              Effect.catch((error) => (model.epoch === epoch && episodeHasEnded() && error instanceof V1SyncError && error.code === "client_stopped" ? Effect.void : Effect.fail(error))),
              Effect.asVoid,
              Effect.ensuring(
                Effect.gen(function* () {
                  if (pendingEpisodeEnd === completed) pendingEpisodeEnd = null;
                  yield* Deferred.succeed(completed, undefined);
                }),
              ),
            );
          }),
        join: () =>
          Effect.suspend(() => {
            if (model.state === "live") return Effect.void;
            if (joinDeferred) return Deferred.await(joinDeferred);
            platform.mediaDevices.allowRetry?.();
            return offerJoin().pipe(Effect.flatMap(Deferred.await));
          }),
        leave: (initiator = "app") =>
          Effect.gen(function* () {
            model.joinCancelled = true;
            joinAttempt.leave(initiator);
            if (activeJoin) yield* Fiber.interrupt(activeJoin);
            return yield* enqueue(performLeave(initiator));
          }),
        runCommand: <A, E>(operation: (ports: ConnectionPorts) => Effect.Effect<A, E>) =>
          enqueue(
            Effect.gen(function* () {
              const ports = portsFor(model);
              if (!active(model) || !ports || ports.sync.getSnapshot().connection.phase !== "live") return yield* Effect.fail(lifecycleFailure("invalid_state", true, "Connection interrupted. Try again when reconnected."));
              return ports;
            }),
          ).pipe(
            Effect.flatMap((ports) =>
              withFreshAccess(() =>
                Effect.suspend<A, E | ConnectionLifecycleFailure, never>(() => {
                  if (!active(model) || ports.sync !== model.sync) return Effect.fail(lifecycleFailure("invalid_state", true, "Connection interrupted. Try again when reconnected."));
                  return operation(ports).pipe(Effect.flatMap((value) => (active(model) && ports.sync === model.sync ? Effect.succeed(value) : Effect.fail(lifecycleFailure("invalid_state", true, "The command belongs to an inactive Connection")))));
                }),
              ),
            ),
          ),
        runPortCommand: (operation) => withFreshAccess(operation),
        nowUnsafe: () => clock.currentTimeMillisUnsafe(),
        scheduleUnsafe: (callback, milliseconds) => platform.clock.setTimeout(callback, milliseconds),
        cancelScheduleUnsafe: (handle) => platform.clock.clearTimeout(handle),
        createId: () => platform.createId?.() ?? `local-${++fallbackIdentifier}`,
        recordTransportDiagnostic: onTransportDiagnostic,
      } satisfies ConnectionLifecycleCapability;
    }),
  );
/** Feature observers cannot affect lifecycle ownership, so their failures are dropped. */
function notifyObservers<Args extends unknown[]>(observers: Iterable<(...args: Args) => void>, ...args: Args): void {
  for (const observer of observers) {
    try {
      observer(...args);
    } catch {
      // Dropped on purpose; see above.
    }
  }
}
function localTracksOf(model: Model): MediaStreamTrack[] {
  return (model.media?.getSnapshot().localTracks ?? []).map(({ track }) => track);
}
function liveTracks(stream: MediaStream | null | undefined): MediaStreamTrack[] {
  return (stream?.getTracks() ?? []).filter((track) => track.readyState !== "ended");
}
function idleSnapshot(): ConnectionLifecycleSnapshot {
  return Object.freeze({ state: "idle", subject: null, episode: null, connection: Object.freeze({ sync: "idle", media: "idle" }), failure: null });
}
function snapshotFor(model: Model, access: ParsedAccessGrant | null): ConnectionLifecycleSnapshot {
  const control = model.syncSnapshot?.optimisticControl ?? model.syncSnapshot?.control;
  return Object.freeze({
    state: model.state,
    subject: subjectFor(access),
    episode: episodeFor(access, control),
    connection: Object.freeze({
      syncHealth: model.syncSnapshot?.connection.health,
      sync: model.syncSnapshot?.connection.phase === "live" && model.syncNoticeUnresponsive ? "unresponsive" : transportPhase(model.syncSnapshot?.connection.phase),
      media: transportPhase(model.mediaSnapshot?.connection.phase),
      ...(model.syncSnapshot?.connection.serverDrain && transportPhase(model.mediaSnapshot?.connection.phase) === "healthy" ? { serverDrain: true } : {}),
    }),
    failure: model.failure ? Object.freeze({ ...model.failure }) : null,
    episodeEnded: model.episodeEndConfirmed,
    episodeEndReason: model.episodeEndReason,
    removedByHost: model.removedByHost,
    timedOut: model.timedOut,
    ...waitingSnapshot(model.capacityWait),
  });
}
function portsFor(model: Model): ConnectionPorts | null {
  return model.sync && model.media ? { sync: model.sync, media: model.media } : null;
}
function active(model: Model): boolean {
  return !model.closed && (model.state === "live" || model.state === "reconnecting");
}
function episodeEndedFailure(): ConnectionLifecycleFailure {
  return lifecycleFailure("episode_ended", false, "The Episode has ended");
}
function joinCancelledFailure(): ConnectionLifecycleFailure {
  return lifecycleFailure("invalid_state", false, "Join was cancelled by Leave");
}
function toFailure(value: ConnectionLifecycleFailure): ConnectionFailure {
  return Object.freeze({ code: value.code, action: null, recoverable: value.recoverable, message: value.message, ...(value.sync ? { sync: value.sync } : {}), ...mediaDeviceFields(value), ...mediaRefusalField(value.cause), ...mediaIceFailureField(value.cause) });
}
function startFailure(code: LifecycleFailureCode, message: string): (cause: unknown) => ConnectionLifecycleFailure {
  return (cause) => (accessRejected(cause) ? lifecycleFailure("invalid_access", false, "Access was rejected", cause) : lifecycleFailure(code, true, message, cause));
}
function accessFailure(value: ConnectionAccessFailure): ConnectionLifecycleFailure {
  const rejectedMessage = connectionSuperseded(value) ? "Access was rejected. Another tab or device may be using it. Rejoin explicitly to continue." : "Access was rejected";
  return lifecycleFailure(value.code === "access.invalid" ? "invalid_access" : "access_unavailable", value.code === "access.unavailable", value.code === "access.invalid" ? rejectedMessage : accessUnavailableMessage(value.cause), value.cause);
}
function connectionSuperseded(failure: unknown): boolean {
  const cause = failure instanceof ConnectionAccessFailure ? failure.cause : failure;
  return cause instanceof AccessGrantError ? cause.reason === "connection_superseded" : typeof cause === "object" && cause !== null && "code" in cause && cause.code === "participant.connection_superseded";
}
function failureFromCause(cause: unknown, code: LifecycleFailureCode, message: string): ConnectionLifecycleFailure {
  if (sfuAccessRejected(cause)) return lifecycleFailure("invalid_access", false, "Media access was rejected. Rejoin explicitly to continue.", cause);
  if (cause instanceof ConnectionLifecycleFailure) return cause;
  if (cause instanceof ConnectionAccessFailure) return accessFailure(cause);
  if (cause instanceof AccessGrantError || connectionSuperseded(cause)) return accessFailure(new ConnectionAccessFailure({ code: "access.invalid", cause }));
  if (cause instanceof ConnectionError) return lifecycleFailure(cause.code, cause.recoverable, cause.message, cause);
  // Only the person can undo a refusal, so recovery must not run it again.
  if (cause instanceof DOMException && cause.name === "NotAllowedError") return lifecycleFailure("permission_denied", false, "Media permission was denied", cause);
  return lifecycleFailure(code, true, message, cause);
}
function accessRejected(cause: unknown): boolean {
  return cause instanceof ConnectionError ? cause.code === "invalid_access" : typeof cause === "object" && cause !== null && "code" in cause && (cause.code === "access.invalid" || cause.code === "participant.connection_superseded");
}
function boundedInteger(value: number | undefined, fallback: number, minimum: number, maximum: number): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < minimum || result > maximum) throw new TypeError(`Expected an integer between ${minimum} and ${maximum}`);
  return result;
}
function syncTerminalFailure(snapshot: V1EpisodeSnapshot): ConnectionLifecycleFailure {
  const reason = snapshot.connection.terminalReason;
  if (reason === "state_digest_recovery_failed") return lifecycleFailure("state_digest_recovery_failed", false, "The Episode state could not be recovered from an authoritative snapshot");
  if (reason === "episode_ended") return episodeEndedFailure();
  if (reason === "stale_participant_generation") return lifecycleFailure("invalid_access", false, "Call access was replaced. Another tab or device may be using it. Rejoin explicitly to request access again.");
  if (reason === "participant_inactive" || reason === "participant_removed" || reason === "access_rejected") return lifecycleFailure("invalid_access", false, "Participant access is no longer valid");
  if (reason === "entry_timeout") return lifecycleFailure("sync_start_failed", true, "Call entry was not confirmed in time");
  return lifecycleFailure("sync_start_failed", true, "The Sync transport needs recovery");
}

function syncStartupFailure(snapshot: V1EpisodeSnapshot): ConnectionLifecycleFailure {
  const evidence = snapshot.connection.connectFailure ?? snapshot.connection.connectAttempt;
  const attempts = snapshot.connection.connectAttempt?.attempt;
  const sync = evidence ? { ...evidence, ...(attempts === undefined ? {} : { attempts }) } : undefined;
  const message = sync?.opened === false ? "Sync could not reach the call service" : "Sync could not connect";
  return new ConnectionLifecycleFailure({ code: syncConnectFailureCode(sync), recoverable: true, message: `${message}${sync ? ` ${formatSyncConnectDiagnostic(sync)}` : " before the startup deadline"}`, ...(sync ? { sync: Object.freeze({ ...sync }) } : {}) });
}

// The expired seat cannot reconnect with the same grant; only a new admission can retry it.
function syncAutoRecoverable(snapshot: V1EpisodeSnapshot, failure: ConnectionLifecycleFailure): boolean {
  return failure.recoverable && snapshot.connection.terminalReason !== "entry_timeout";
}

function sameBindingCredential(current: ParsedAccessGrant | null, original: ParsedAccessGrant): ParsedAccessGrant {
  return current?.media.clientPayload.connectionId === original.media.clientPayload.connectionId ? current : original;
}
