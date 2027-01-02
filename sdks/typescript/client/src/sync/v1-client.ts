import { observeWebFocus } from "./focus-web";
import { v1NegotiatedExtensions } from "./v1-negotiated-extensions";
import { sameHead, sameRawHead } from "./v1-frame-head";
import type { TransportDiagnostic } from "../transport-diagnostics";
import { safeSyncCloseReason, syncDialHost, type SyncConnectDiagnostic } from "./connect-diagnostics";
import { V1SocketCloseLog } from "./v1-socket-close-log";
import { SYNC_HEALTH_BUDGET, V1SyncHealth } from "./v1-health";
import { prefetchDialToken, SyncDialDeadline } from "./dial-deadline";
import { LinkWatch, type LinkJudge } from "./link-watch";
import type { V1Capability } from "../generated/capabilities";
import { SyncProtocolLimits, type SyncV1ClientFrame, type SyncV1ServerFrame } from "../generated/sync";
import type { ClientMediaPlane } from "../media/plane";
import { sessionBaggage } from "../session";
import type { ChalkChatReactionInput, ChalkChatReactions, ChalkChatMessage, ChalkChatPageResult, ChalkChatReadReceipt, ChalkReaction, ChalkReactionEvent, ChalkSendChatMessageInput, ChalkSyncV1CollaborationCapability } from "../collaboration/types";
import { createV1ExtensionReplicas, disconnectV1Extensions, receiveV1ExtensionFrame } from "./v1-extensions";
import { encodeV1ClientFrame, decodeInboundV1Frame } from "./v1-codec";
import { V1CollaborationState } from "./v1-collaboration-state";
import { V1CommandScheduler, type V1OperationFrameFactory } from "./v1-command-scheduler";
import type { CommandOptions, Recovery, RequestDeferred, RequestOptions } from "./v1-client-types";
import { rejectV1Deferred as rejectDeferred, resolveV1Deferred as resolveDeferred } from "./v1-deferred";
import { syncAccessRefused, V1SyncError } from "./v1-error";
import { v1Hello } from "./v1-hello";
import { frameSignature, rememberBoundedEvidence } from "./v1-frame-signature";
import { V1LiveTargetCoordinator } from "./v1-live-target-coordinator";
import { reportLiveTarget } from "./v1-live-target-telemetry";
import { InMemoryV1PendingTargetStore } from "./v1-persistence";
import { V1TimerMap } from "./v1-timer-map";
import { copyProjection, copyPublication, mediaItem, mediaKey, presenceItem, updateProjection, validMediaPublication } from "./v1-projection-items";
import { assertV1Url, syncEntryUrl } from "./v1-url";
import { applyV1Event, optimisticV1Control, restoreV1Snapshot, V1ReplicaError, V1StateDigestMismatchError } from "./v1-reducer";
import type {
  V1AdmissionTarget,
  V1AssignableRole,
  V1CommandResult,
  V1ControlState,
  V1DirectedRequest,
  V1DirectedRequestResult,
  V1MediaPublication,
  V1MediaPause,
  V1MediaSource,
  V1PendingTarget,
  V1Presence,
  V1Projection,
  V1CollaborationEvent,
  V1CollaborationClient,
  V1CollaborationExtensionState,
  V1EpisodeSnapshot,
  V1SelfMediaTargetResult,
  V1Socket,
  V1SyncClientOptions,
  V1TargetCommand,
} from "./v1-types";
type SocketCloseEvent = Parameters<NonNullable<V1Socket["onclose"]>>[0];
type ServerFrame<Type extends SyncV1ServerFrame["type"]> = Extract<SyncV1ServerFrame, { readonly type: Type }>;
const encoder = new TextEncoder();
const MAX_REPLAY_EVENTS = SyncProtocolLimits.completeReplayMaxEvents;
const MAX_REPLAY_BYTES = SyncProtocolLimits.completeReplayEncodedBytes;
const MAX_PROJECTION_EVENT_EVIDENCE = 256;
const CLIENT_RESTART_CLOSE_CODE = 4000;
/** Sync servers that rejected a hello carrying `baggage` because they predate the session ID. Kept for the page or app run only. */
const baggageRejectingServers = new Set<string>();
const DEFAULT_RECONNECT_DELAY_MS = 250;
const MAX_RECONNECT_DELAY_MS = 5000;
const FAST_RECONNECT_ATTEMPTS = 8;
const STABLE_LIVE_MS = 10000;
const DIGEST_RECOVERY_COOLDOWN_MS = 60000;
export { V1SyncError } from "./v1-error";
export class V1SyncClient implements V1CollaborationClient {
  readonly #options: V1SyncClientOptions;
  readonly #commandScheduler: V1CommandScheduler;
  readonly #listeners = new Set<(snapshot: V1EpisodeSnapshot) => void>();
  readonly #mediaPauseListeners = new Set<(pause: V1MediaPause) => void>();
  readonly #requestListeners = new Set<(request: V1DirectedRequest) => void>();
  readonly #collaborationState: V1CollaborationState;
  readonly #controlHeads = new Map<number, string>();
  #snapshotRevision: number | null = null;
  readonly #controlEvents = new Map<number, string>();
  readonly #liveTargets: V1LiveTargetCoordinator;
  #entryPending = false;
  // Older Sync rejects new hello fields, so entry confirmation is requested on the URL and granted in welcome.
  readonly #requests = new Map<string, RequestDeferred>();
  readonly #mediaEventEvidence = new Map<number, string>();
  readonly #presenceEventEvidence = new Map<number, string>();
  #phase: V1EpisodeSnapshot["connection"] = { phase: "idle" };
  #socket: V1Socket | null = null;
  #control: V1ControlState | null = null;
  #remoteMediaAllowed: boolean | undefined;
  #media: V1Projection<V1MediaPublication> | null = null;
  #presence: V1Projection<V1Presence> | null = null;
  #participantId: string | null = null;
  #participantGeneration: number | null = null;
  #participantIdentityId: string | undefined;
  #entryGeneration: number | null = null;
  #recovery: Recovery | null = null;
  #snapshotRecoveryRequested = false;
  #lastDigestRecoveryAt: number | null = null;
  #started = false;
  #startupGeneration = 0;
  #connectionGeneration = 0;
  readonly #dial = new SyncDialDeadline();
  #dialTimeoutCount = 0;
  #connectStartedAt: number | null = null;
  #connectAttemptCount = 0;
  readonly #closes = new V1SocketCloseLog();
  #welcomedSocket: V1Socket | null = null;
  #lastHeartbeatReplyAt: number | null = null;
  #extensions = v1NegotiatedExtensions();
  #focusCleanup: (() => void) | null = null;
  readonly #replicas = createV1ExtensionReplicas(() => ({ socket: this.#socket, phase: this.#phase.phase, extensions: this.#extensions }), { requestId: () => this.#nextRequestId(), recover: () => this.#recover("invalid_frame") });
  readonly annotation = this.#replicas.annotation;
  readonly documentAnnotation = this.#replicas.documentAnnotation;
  readonly presenting = this.#replicas.presenting;
  readonly agents = this.#replicas.agents;
  readonly #watch: LinkWatch;
  /** Tells a recovery whether the drop was proven short. */
  readonly link: LinkJudge;
  #opened = false;
  #connectFailure: SyncConnectDiagnostic | undefined;
  get #dialing(): boolean {
    return this.#phase.phase === "connecting" || this.#phase.phase === "recovering";
  }
  #connectDiagnostic(): SyncConnectDiagnostic {
    const now = this.#clock().now();
    return { stage: this.#opened ? "hello" : "upgrade", opened: this.#opened, closeCode: null, closeReason: null, durationMs: Math.max(0, now - (this.#connectStartedAt ?? now)), attempt: this.#connectAttemptCount, host: syncDialHost(this.#socket?.url ?? this.#options.url) };
  }
  #reconnectAttempt = 0;
  #liveSince: number | null = null;
  /** The socket whose hello carried baggage and has not been answered by a welcome yet. */
  #baggageHelloSocket: V1Socket | null = null;
  readonly #timers = new V1TimerMap(() => this.#clock());
  #health = new V1SyncHealth();
  #unsubscribeLifecycle: (() => void) | undefined;
  #inbound = Promise.resolve();
  #transportAvailable = true;
  #online = true;
  #active = true;
  #unsubscribeLocalMedia: (() => void) | undefined;
  #unsubscribeRemoteMedia: (() => void) | undefined;
  #localPublications: readonly V1MediaPublication[] = [];
  #remotePublications: readonly V1MediaPublication[] = [];
  constructor(options: V1SyncClientOptions) {
    assertV1Url(options.url);
    this.#options = options;
    this.#watch = new LinkWatch({ wall: () => this.#now(), mono: options.monotonic ?? (() => performance.now()) }, options.page === undefined ? (typeof document === "object" ? document : null) : options.page);
    this.link = this.#watch;
    this.#commandScheduler = new V1CommandScheduler({
      store: options.pendingStore ?? new InMemoryV1PendingTargetStore(),
      ids: options.ids,
      maxPendingCommands: options.maxPendingCommands,
      maxPendingBytes: options.maxPendingBytes,
      maxPendingAgeMs: options.maxPendingAgeMs,
      maxOperationPendingAgeMs: options.maxOperationPendingAgeMs,
      retryDelayMs: options.retryDelayMs,
      clock: () => this.#clock(),
      isStarted: () => this.#started,
      sendIfLive: (frame) => this.#sendIfLive(frame),
      stateChanged: () => this.#emit(),
      ackHeadIsProven: (ack) => this.#ackHeadIsProven(ack),
      selfCapabilities: () => this.#selfCapabilities(),
      controlHead: () => {
        const control = this.#requireControl();
        return { revision: control.revision, state_digest: control.stateDigest };
      },
    });
    this.#liveTargets = new V1LiveTargetCoordinator({
      mediaPlane: options.mediaPlane,
      requestIds: options.requestIds,
      retryDelayMs: options.retryDelayMs,
      clock: () => this.#clock(),
      participantId: () => this.#participantId,
      isLive: () => this.#phase.phase === "live",
      requestIdInUse: (requestId) => this.#requests.has(requestId),
      assertCapacity: () => this.#assertCapacity(),
      sendIfLive: (frame) => this.#sendIfLive(frame),
      stateChanged: () => this.#emit(),
    });
    this.#collaborationState = new V1CollaborationState({
      clock: () => this.#clock(),
      request: options.collaboration,
      requestIds: options.requestIds,
      maxPendingRequests: options.maxPendingCollaborationRequests,
      isLive: () => this.#phase.phase === "live",
      send: (frame) => this.#send(frame),
      stateChanged: () => this.#emit(),
    });
  }
  restartTransport(): void {
    this.#recover("lifecycle transport deadline");
  }
  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    this.#watch.open();
    this.#connectAttemptCount = 0;
    this.#closes.reset();
    this.#lastHeartbeatReplyAt = null;
    this.#connectFailure = undefined;
    const startupGeneration = ++this.#startupGeneration;
    let stored: readonly V1PendingTarget[];
    try {
      stored = await this.#commandScheduler.load();
    } catch (error) {
      if (startupGeneration === this.#startupGeneration) {
        this.#started = false;
        this.#watch.close();
      }
      throw error;
    }
    if (!this.#started || startupGeneration !== this.#startupGeneration) return;
    this.#commandScheduler.reconcileStored(stored);
    this.#subscribeMediaPlane(this.#options.mediaPlane);
    this.#unsubscribeLifecycle = this.#options.lifecycle?.subscribe((event) => this.#handleLifecycle(event));
    this.#connect();
  }
  stop(): void {
    this.#started = false;
    this.#watch.close();
    this.#entryPending = false;
    this.#entryGeneration = null;
    this.#startupGeneration += 1;
    this.#unsubscribeLifecycle?.();
    this.#unsubscribeLifecycle = undefined;
    this.#dial.cancel();
    this.#timers.cancelAll();
    this.#commandScheduler.stop("client_stopped");
    this.#unsubscribeMediaPlane();
    this.#socket?.close(1000, "client stopped");
    this.#socket = null;
    this.#phase = { phase: "stopped" };
    disconnectV1Extensions(this.#replicas, true);
    this.#options.mediaPlane?.remotePublicationsChanged?.([], "unavailable");
    this.#rejectEphemeral("client_stopped");
    this.#collaborationState.disconnect("client_stopped");
    this.#localPublications = [];
    this.#remotePublications = [];
    this.#liveTargets.resetLocalMedia();
    this.#emit();
  }
  /** Announces completed startup; transport recovery resends until acknowledged. */
  async confirmEntered(): Promise<void> {
    this.#requireLive();
    // Completed startup survives an older Sync that confirms at hello. A later
    // connection may negotiate confirmation for the first time.
    this.#entryPending = true;
    // Without negotiation, Sync confirmed the entry at hello.
    if (!this.#extensions.entryConfirmation) return;
    this.#send({ type: "entered" });
  }
  /** True when the connected Sync advertised `media_off_reason` in its welcome, so media items may carry `off_reason`. */
  offReasonNegotiated(): boolean {
    return this.#extensions.mediaOffReason;
  }
  /** Tells the other guests how well this link carries the call. A Sync without the extension is never sent the frame. */
  setConnectionQuality(quality: "good" | "weak" | "poor"): void {
    if (!this.#extensions.connectionQuality || this.#phase.phase !== "live") return;
    this.#send({ type: "connection_quality_set", quality });
  }
  setAppState(state: "active" | "inactive" | "background", windowed: boolean): void {
    if (!this.#extensions.appState || this.#phase.phase !== "live") return;
    this.#send({ type: "app_state_set", state, windowed });
  }
  getSnapshot(): V1EpisodeSnapshot {
    const pendingCommands = this.#commandScheduler.pendingCommands;
    const optimisticControl = this.#control && this.#participantId ? optimisticV1Control(this.#control, this.#participantId, pendingCommands) : this.#control;
    return {
      connection: {
        ...this.#phase,
        recoveryDiagnostic: { socketAttempts: this.#connectAttemptCount, socketCloses: this.#closes.closes.slice(), omittedSocketCloses: this.#closes.omitted, lastHeartbeatReplyAt: this.#lastHeartbeatReplyAt },
        ...(this.#connectStartedAt !== null && this.#dialing ? { connectAttempt: this.#connectDiagnostic() } : {}),
        ...(this.#connectFailure && this.#dialing ? { connectFailure: this.#connectFailure } : {}),
        ...(this.#phase.phase === "live" ? { health: this.#health.health } : {}),
        ...(this.#dialTimeoutCount ? { dialTimeoutCount: this.#dialTimeoutCount } : {}),
        ...(this.#closes.serverDrain ? { serverDrain: true } : {}),
      },
      participantId: this.#participantId,
      participantGeneration: this.#participantGeneration,
      participantIdentityId: this.#participantIdentityId,
      control: this.#control,
      optimisticControl,
      media: copyProjection(this.#media),
      presence: copyProjection(this.#presence),
      mediaPlane: { local: this.#localPublications.map(copyPublication), remote: this.#remotePublications.map(copyPublication) },
      localMedia: this.#liveTargets.getLocalMedia(),
      pendingCommandCount: this.#commandScheduler.pendingCount,
    };
  }
  subscribe(listener: (snapshot: V1EpisodeSnapshot) => void): () => void {
    this.#listeners.add(listener);
    listener(this.getSnapshot());
    return () => this.#listeners.delete(listener);
  }
  onMediaPause(listener: (pause: V1MediaPause) => void): () => void {
    this.#mediaPauseListeners.add(listener);
    return () => this.#mediaPauseListeners.delete(listener);
  }
  #notifyMediaPause(event: ServerFrame<"event">): void {
    if (event.name === "episode_ended") this.#options.mediaPlane?.remotePublicationsChanged?.([]);
    const source = event.name === "participant_microphone_stopped" ? "microphone" : event.name === "participant_camera_stopped" ? "camera" : event.name === "participant_screen_share_stopped" ? "screen" : null;
    if (source && "participant_id" in event.payload && event.payload.participant_id === this.#participantId) {
      for (const listener of this.#mediaPauseListeners) listener({ source, revision: event.revision });
    }
  }
  onDirectedRequest(listener: (request: V1DirectedRequest) => void): () => void {
    this.#requestListeners.add(listener);
    return () => this.#requestListeners.delete(listener);
  }
  getCollaborationExtensionState(): V1CollaborationExtensionState {
    return this.#collaborationState.getState();
  }
  getParticipantCollaborationCapabilities(): Readonly<Record<string, readonly ChalkSyncV1CollaborationCapability[]>> {
    return this.#collaborationState.getParticipantCapabilities();
  }
  subscribeCollaboration(listener: (event: V1CollaborationEvent) => void): () => void {
    return this.#collaborationState.subscribe(listener);
  }
  sendReaction(reaction: ChalkReaction): Promise<ChalkReactionEvent> {
    return this.#collaborationState.sendReaction(reaction);
  }
  sendChatMessage(input: ChalkSendChatMessageInput): Promise<ChalkChatMessage> {
    return this.#collaborationState.sendChatMessage(input);
  }
  reactToChatMessage(input: ChalkChatReactionInput): Promise<ChalkChatReactions> {
    return this.#collaborationState.reactToChatMessage(input);
  }

  markChatRead(sequence: string): Promise<ChalkChatReadReceipt> {
    return this.#collaborationState.markChatRead(sequence);
  }
  readChatPage(input: { readonly beforeSequence?: string; readonly afterSequence?: string; readonly limit: number }): Promise<ChalkChatPageResult> {
    return this.#collaborationState.readChatPage(input);
  }
  setHandRaised(raised: boolean, options?: CommandOptions): Promise<V1CommandResult> {
    return this.#sendTarget({ name: "set_hand_raised", payload: { raised } }, options);
  }
  setDisplayName(displayName: string, options?: CommandOptions): Promise<V1CommandResult> {
    return this.#sendTarget({ name: "set_display_name", payload: { display_name: displayName } }, options);
  }
  setAdmissionPolicy(policy: V1AdmissionTarget, options?: CommandOptions): Promise<V1CommandResult> {
    return this.#sendTarget({ name: "set_admission_policy", payload: { policy } }, options);
  }
  stepAway(reason: "reading" | "notes" | "break", options?: CommandOptions): Promise<V1CommandResult> {
    return this.#sendTarget({ name: "set_focus_step_away", payload: { reason } }, options);
  }
  returnFromStepAway(options?: CommandOptions): Promise<V1CommandResult> {
    return this.#sendTarget({ name: "clear_focus_step_away", payload: {} }, options);
  }
  allowOtherTabs(minutes: number, options?: CommandOptions): Promise<V1CommandResult> {
    if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 240) throw new V1SyncError("allowance must be a whole number of minutes from 1 through 240", "invalid_payload");
    return this.#sendTarget({ name: "open_focus_allowance", payload: { minutes } }, options);
  }
  endAllowance(options?: CommandOptions): Promise<V1CommandResult> {
    return this.#sendTarget({ name: "close_focus_allowance", payload: {} }, options);
  }
  assignRole(participantId: string, role: V1AssignableRole, options?: CommandOptions): Promise<V1CommandResult> {
    return this.#sendTarget({ name: "assign_roles", payload: { participant_id: participantId, role } }, options);
  }
  admit(admissionRequestId: string, options?: CommandOptions): Promise<V1CommandResult> {
    return this.#sendOperation((commandId) => ({ type: "operation", command_id: commandId, name: "admit_participant", payload: { admission_request_id: admissionRequestId } }), options);
  }
  deny(admissionRequestId: string, options?: CommandOptions): Promise<V1CommandResult> {
    return this.#sendOperation((commandId) => ({ type: "operation", command_id: commandId, name: "deny_admission", payload: { admission_request_id: admissionRequestId } }), options);
  }
  muteParticipant(participantId: string, options?: CommandOptions): Promise<V1CommandResult> {
    return this.#sendOperation((commandId) => ({ type: "operation", command_id: commandId, name: "mute_participant", payload: { participant_id: participantId } }), options);
  }
  stopParticipantCamera(participantId: string, options?: CommandOptions): Promise<V1CommandResult> {
    return this.#sendOperation((commandId) => ({ type: "operation", command_id: commandId, name: "stop_participant_camera", payload: { participant_id: participantId } }), options);
  }
  stopParticipantScreenShare(participantId: string, options?: CommandOptions): Promise<V1CommandResult> {
    return this.#sendOperation((commandId) => ({ type: "operation", command_id: commandId, name: "stop_participant_screen_share", payload: { participant_id: participantId } }), options);
  }
  removeParticipant(participantId: string, options?: CommandOptions): Promise<V1CommandResult> {
    return this.#sendOperation((commandId) => ({ type: "operation", command_id: commandId, name: "remove_participant", payload: { participant_id: participantId } }), options);
  }
  startRecording(
    options?: CommandOptions & {
      readonly recordingId?: string;
    },
  ): Promise<{
    readonly recordingId: string;
    readonly result: V1CommandResult;
  }> {
    const recordingId = options?.recordingId ?? this.#nextRequestId();
    return this.#sendOperation((commandId) => ({ type: "operation", command_id: commandId, name: "start_recording", payload: { recording_id: recordingId } }), options).then((result) => ({ recordingId, result }));
  }
  stopRecording(recordingId: string, options?: CommandOptions): Promise<V1CommandResult> {
    return this.#sendOperation((commandId) => ({ type: "operation", command_id: commandId, name: "stop_recording", payload: { recording_id: recordingId } }), options);
  }
  leave(options?: CommandOptions): Promise<V1CommandResult> {
    return this.#sendOperation((commandId) => ({ type: "operation", command_id: commandId, name: "participant_leave", payload: {} }), options);
  }
  endEpisode(options?: CommandOptions): Promise<V1CommandResult> {
    return this.#sendOperation((commandId) => ({ type: "operation", command_id: commandId, name: "end_episode", payload: {} }), options);
  }
  extendEpisode(minutes: number, options?: CommandOptions): Promise<V1CommandResult> {
    if (!Number.isSafeInteger(minutes) || minutes < 1) throw new V1SyncError("episode extension must be a positive whole number of minutes", "invalid_payload");
    return this.#sendOperation((commandId) => ({ type: "operation", command_id: commandId, name: "extend_episode", payload: { extension_seconds: minutes * 60 } }), options);
  }
  setMicrophoneEnabled(enabled: boolean, options?: RequestOptions): Promise<V1SelfMediaTargetResult> {
    return this.#sendLiveTarget("set_microphone_enabled", "microphone", enabled, options);
  }
  setCameraEnabled(enabled: boolean, options?: RequestOptions): Promise<V1SelfMediaTargetResult> {
    return this.#sendLiveTarget("set_camera_enabled", "camera", enabled, options);
  }
  setScreenShareEnabled(enabled: boolean, options?: RequestOptions): Promise<V1SelfMediaTargetResult> {
    return this.#sendLiveTarget("set_screen_share_enabled", "screen", enabled, options);
  }
  #sendLiveTarget(name: "set_microphone_enabled" | "set_camera_enabled" | "set_screen_share_enabled", source: V1MediaSource, enabled: boolean, options?: RequestOptions): Promise<V1SelfMediaTargetResult> {
    const requestId = options?.requestId ?? this.#nextRequestId();
    return reportLiveTarget(this.#options.telemetry, name, enabled, requestId, () => this.#liveTargets.send(name, source, enabled, { ...options, requestId }));
  }
  requestUnmute(participantId: string, options?: RequestOptions): Promise<V1DirectedRequestResult> {
    return this.#sendDirectedRequest("request_unmute", participantId, options);
  }
  requestStartCamera(participantId: string, options?: RequestOptions): Promise<V1DirectedRequestResult> {
    return this.#sendDirectedRequest("request_start_camera", participantId, options);
  }
  async #sendTarget(command: V1TargetCommand, options?: CommandOptions): Promise<V1CommandResult> {
    return this.#commandScheduler.sendTarget(command, this.#liveTargets.pendingCount + this.#requests.size, options);
  }
  #sendOperation(createFrame: V1OperationFrameFactory, options?: CommandOptions): Promise<V1CommandResult> {
    return this.#commandScheduler.sendOperation(createFrame, this.#liveTargets.pendingCount + this.#requests.size, options);
  }
  #sendDirectedRequest(name: "request_unmute" | "request_start_camera", participantId: string, options?: RequestOptions): Promise<V1DirectedRequestResult> {
    this.#assertCapacity();
    if (this.#phase.phase !== "live") return Promise.reject(new V1SyncError("directed requests are live-only and are never queued for replay", "not_live"));
    const requestId = options?.requestId ?? this.#nextRequestId();
    if (this.#requests.has(requestId) || this.#liveTargets.has(requestId)) throw new V1SyncError("request ID is already pending", "request_id_conflict");
    const frame = { type: "directed_request", request_id: requestId, name, target_participant_id: participantId } as const;
    encodeV1ClientFrame(frame);
    const promise = new Promise<V1DirectedRequestResult>((resolve, reject) => this.#requests.set(requestId, { resolve, reject, settled: false, frame }));
    this.#send(frame);
    return promise;
  }
  #startFocusReporting(): void {
    this.#focusCleanup?.();
    this.#focusCleanup = null;
    if (!this.#extensions.appState) return;
    const isScreenSharing = () => this.#localPublications.some((publication) => (publication.source === "screen" || publication.source === "screen_audio") && publication.enabled);
    const report = (state: "active" | "inactive" | "background", windowed: boolean) => this.setAppState(state, windowed);
    if (this.#options.observeAppState) {
      this.#focusCleanup = this.#options.observeAppState({ report, isScreenSharing });
      return;
    }
    if (typeof document === "undefined" || typeof window === "undefined") return;
    this.#focusCleanup = observeWebFocus(
      {
        document,
        window,
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
        isScreenSharing,
      },
      ({ state, windowed }) => report(state, windowed),
    );
  }
  #connect(): void {
    if (!this.#started || !this.#transportAvailable || this.#socket || this.#phase.phase === "terminal") return;
    this.#phase = { phase: "connecting" };
    const attempt = ++this.#connectAttemptCount;
    this.#connectStartedAt = this.#clock().now();
    const socketStartedAt = this.#connectStartedAt;
    this.#opened = false;
    // A pending retry must not erase a rejected upgrade. An earlier hello is
    // no longer the failing stage once its replacement is trying to open.
    if (this.#connectFailure?.opened) this.#connectFailure = undefined;
    this.#emit();
    this.#extensions = v1NegotiatedExtensions();
    let socket: V1Socket;
    try {
      socket = this.#options.webSocket.connect(syncEntryUrl(this.#options.url, this.#entryGeneration, this.#options.entryConfirmation === true, this.#options.deviceKind));
    } catch {
      this.#connectFailure = this.#connectDiagnostic();
      this.#emit();
      // Never propagate constructor exceptions: browsers can include the credentialed URL.
      throw new V1SyncError("Sync WebSocket could not be created", "sync_start_failed");
    }
    const connectionGeneration = ++this.#connectionGeneration;
    this.#socket = socket;
    const token = prefetchDialToken(() => this.#options.token(this.#closes.seatTurnedAway));
    this.#dial.start(
      this.#clock(),
      () => {
        this.#dialTimeoutCount += 1;
        this.#connectFailure = this.#connectDiagnostic();
        this.#recover("WebSocket dial timeout");
      },
      this.#options.dialTimeoutMs,
    );
    socket.onopen = () => {
      if (socket !== this.#socket) return;
      this.#dial.cancel();
      this.#opened = true;
      this.#diagnostic({ event: "sync_socket_open", attempt: this.#connectAttemptCount, duration_ms: this.#clock().now() - socketStartedAt });
      this.#connectFailure = undefined;
      void this.#authenticate(socket, token);
    };
    socket.onmessage = (event) => {
      this.#inbound = this.#inbound.then(() => this.#receive(socket, event.data));
    };
    socket.onclose = (event) => this.#socketClosed(socket, event, connectionGeneration, socketStartedAt, attempt);
    socket.onerror = () => {
      if (socket === this.#socket && this.#dialing) {
        this.#connectFailure ??= this.#connectDiagnostic();
        this.#emit();
      }
      socket.close(CLIENT_RESTART_CLOSE_CODE, "transport error");
    };
  }
  #socketClosed(socket: V1Socket, event: SocketCloseEvent, connectionGeneration: number, socketStartedAt: number, attempt: number): void {
    this.#diagnostic({
      event: "sync_socket_close",
      close_code: event.code,
      attempt,
      sync_host: syncDialHost(socket.url ?? this.#options.url),
      duration_ms: this.#clock().now() - socketStartedAt,
      ...(this.#lastHeartbeatReplyAt === null ? {} : { heartbeat_gap_ms: this.#now() - this.#lastHeartbeatReplyAt }),
    });
    this.#closes.record(event, this.#started, socket === this.#socket && this.#phase.phase === "live");
    if (socket === this.#socket && this.#opened && socket !== this.#welcomedSocket && event.code !== CLIENT_RESTART_CLOSE_CODE) this.#closes.turnedAway(event);
    if (socket === this.#socket && this.#dialing) {
      this.#connectFailure = { ...this.#connectDiagnostic(), closeCode: event.code, closeReason: safeSyncCloseReason(event.reason) };
      this.#emit();
    }
    this.#clock().setTimeout(() => {
      if (connectionGeneration !== this.#connectionGeneration) return;
      this.#inbound = this.#inbound.then(() => {
        const baggageRejected = event.code === 1009 && this.#baggageRejected(socket);
        if (socket === this.#socket && event.code === 1008 && (event.reason === "" || event.reason === "invalid token" || event.reason === "policy violation" || event.reason === "entry timeout")) {
          this.#phase = { phase: "terminal", terminalReason: event.reason === "entry timeout" ? "entry_timeout" : "access_rejected" };
          this.#emit();
        }
        this.#disconnected(socket, baggageRejected);
      });
    }, 0);
  }
  async #authenticate(socket: V1Socket, pendingToken: Promise<string>): Promise<void> {
    try {
      const token = await pendingToken;
      if (socket !== this.#socket) return;
      this.#phase = { phase: "recovering" };
      const baggage = baggageRejectingServers.has(this.#options.url) ? undefined : sessionBaggage();
      const hello = v1Hello(token, this.#control, this.#options.traceparent, baggage, this.#collaborationState.helloExtension);
      this.#baggageHelloSocket = baggage ? socket : null;
      this.#send(hello);
      this.#emit();
    } catch (error) {
      // Access refused for good (the Episode is over, or the seat was replaced) cannot connect again. Stop here so the call
      // settles from that refusal instead of redialing with it until the recovery budget runs out as "Connection lost".
      if (socket === this.#socket && syncAccessRefused(error)) {
        this.#phase = { phase: "terminal", terminalReason: "access_rejected" };
        this.#timers.cancel("reconnect");
        this.#emit();
        socket.close(1000, "access rejected");
        return;
      }
      socket.close(CLIENT_RESTART_CLOSE_CODE, "authentication failed");
    }
  }
  async #receive(socket: V1Socket, data: unknown): Promise<void> {
    if (socket !== this.#socket) return;
    try {
      const frame = decodeInboundV1Frame(data);
      if (receiveV1ExtensionFrame(frame, this.#replicas, this.#extensions, this.#phase.phase)) return;
      await this.#handleFrame(frame.value);
    } catch (error) {
      if (this.#snapshotRecoveryRequested) this.#failDigestRecovery();
      else if (error instanceof V1StateDigestMismatchError) this.#recoverDigestMismatch();
      else this.#recover("invalid_frame", error instanceof V1ReplicaError && error.message === "invalid_frame" && this.#baggageRejected(socket));
    }
  }
  async #handleFrame(frame: SyncV1ServerFrame): Promise<void> {
    switch (frame.type) {
      case "welcome":
        await this.#welcome(frame);
        return;
      case "replay_page":
        await this.#replay(frame);
        return;
      case "recovery_complete":
        this.#completeRecovery(frame);
        return;
      case "projection_snapshot":
        this.#replaceProjection(frame);
        return;
      case "projection_event":
        this.#applyProjection(frame);
        return;
      case "event":
        this.#requireLive();
        await this.#applyControlEvent(frame);
        return;
      case "ack":
        this.#requireLive();
        await this.#commandScheduler.acknowledge(frame);
        if (frame.outcome === "rejected" && frame.reason === "episode_ended") this.#recoverEndedEpisode();
        return;
      case "retryable_error":
        this.#requireLive();
        this.#commandScheduler.retry(frame.command_id, frame.code);
        return;
      case "live_target_result":
        this.#liveTargets.receive(frame);
        return;
      case "directed_request_result":
        this.#requestResult(frame);
        return;
      case "directed_request":
        this.#directedRequest(frame);
        return;
      case "reaction":
        this.#collaborationState.reaction(frame);
        return;
      case "reaction_result":
        this.#collaborationState.reactionResult(frame);
        return;
      case "chat_message":
        this.#collaborationState.chatMessage(frame);
        return;
      case "chat_send_result":
        this.#collaborationState.chatSendResult(frame);
        return;
      case "chat_page":
        this.#collaborationState.chatPage(frame);
        return;
      case "chat_head":
        this.#collaborationState.chatHead(frame);
        return;
      case "chat_reactions":
        this.#collaborationState.chatReactions(frame);
        break;
      case "chat_reaction_result":
        this.#collaborationState.chatReactionResult(frame);
        break;
      case "chat_read_receipt":
        this.#collaborationState.chatReadReceipt(frame);
        return;
      case "chat_read_result":
        this.#collaborationState.chatReadResult(frame);
        return;
      case "error":
        throw new V1ReplicaError(frame.code);
      case "entered_ack":
        this.#requireLive();
        this.#entryPending = false;
        return;
      case "pong":
        this.#requireLive();
        this.#reportSilence("succeeded");
        this.#watch.ponged();
        this.#lastHeartbeatReplyAt = this.#now();
        this.#observeHealth(() => this.#health.observePong(this.#now()));
        return;
    }
  }
  async #applyControlEvent(frame: ServerFrame<"event">): Promise<void> {
    if (frame.revision <= this.#requireControl().revision) {
      if (this.#controlEvents.get(frame.revision) !== frameSignature(frame)) throw new V1ReplicaError("conflicting or unprovable duplicate control event");
    } else {
      this.#control = await applyV1Event(this.#requireControl(), frame);
      this.#rememberControlHead(this.#control.revision, this.#control.stateDigest);
      this.#rememberControlEvent(frame);
      this.#notifyMediaPause(frame);
    }
    await this.#commandScheduler.settleTerminalLifecycle(frame, this.#participantId);
    await this.#commandScheduler.settleProven();
    const control = this.#requireControl();
    this.#send({ type: "delivery_ack", stream: "control", revision: control.revision, state_digest: control.stateDigest });
    if (this.#control?.status === "ended" || (frame.name === "participant_left" && frame.payload.participant_id === this.#participantId)) this.#participantIdentityId = undefined;
    if (frame.name === "participant_left" && frame.payload.participant_id === this.#participantId) {
      this.#phase = { phase: "terminal", terminalReason: frame.payload.reason === "removed" ? "participant_removed" : "participant_inactive" };
      this.#socket?.close(1000, "participant inactive");
    }
    this.#emit();
  }
  /**
   * Recovers the committed end event before giving up its reason. Bound recovery so an unavailable server cannot strand
   * a finished call.
   */
  #recoverEndedEpisode(): void {
    if (!this.#timers.has("episodeEnd")) {
      this.#timers.schedule(
        "episodeEnd",
        () => {
          if (this.#control?.status === "ended" || this.#phase.phase === "terminal") return;
          this.#phase = { phase: "terminal", terminalReason: "episode_ended" };
          this.#timers.cancel("reconnect");
          this.#socket?.close(1000, "episode ended");
          this.#emit();
        },
        5000,
      );
    }
    this.#recover("episode ended");
  }
  #observeHealth(update: () => void): void {
    const previous = this.#health.health;
    update();
    if (previous !== this.#health.health) this.#emit();
  }
  async #welcome(frame: ServerFrame<"welcome">): Promise<void> {
    if (this.#phase.phase !== "recovering" || this.#recovery) throw new V1ReplicaError("unexpected welcome");
    this.#baggageHelloSocket = null;
    this.#welcomedSocket = this.#socket;
    this.#closes.welcomed();
    this.#collaborationState.acceptWelcome(frame);
    this.#extensions = v1NegotiatedExtensions(frame);
    this.agents.welcomed(this.#extensions.agents);
    this.#entryGeneration = frame.entry_generation ?? this.#entryGeneration;
    this.#participantId = frame.participant_id;
    this.#participantGeneration = frame.participant_generation;
    this.#participantIdentityId = frame.mode === "terminal" ? undefined : frame.participant_identity_id;
    this.#liveTargets.updateFromPublications(this.#localPublications);
    if (frame.mode === "terminal") {
      await this.#commandScheduler.settleTerminalRecovery(frame);
      this.#phase = { phase: "terminal", terminalReason: frame.reason };
      this.#socket?.close(1000, "terminal recovery");
      this.#emit();
      return;
    }
    if (this.#snapshotRecoveryRequested && frame.mode !== "snapshot") throw new V1ReplicaError("digest recovery requires a full snapshot");
    if (frame.mode === "snapshot") {
      const control = await restoreV1Snapshot(frame.snapshot);
      if (!sameHead(control, frame.head)) throw new V1ReplicaError("snapshot head mismatch");
      this.#control = control;
      if (control.status === "ended") this.#options.mediaPlane?.remotePublicationsChanged?.([]);
      this.#snapshotRevision = control.revision;
      this.#finishDigestRecovery();
      this.#controlHeads.clear();
      this.#controlEvents.clear();
      this.#rememberControlHead(this.#control.revision, this.#control.stateDigest);
      await this.#commandScheduler.settleProven();
    }
    if (frame.mode === "replay" && (!this.#control || this.#control.revision >= frame.head.revision)) throw new V1ReplicaError("invalid replay welcome");
    if (frame.mode === "up_to_date" && !sameHead(this.#control, frame.head)) throw new V1ReplicaError("up-to-date head mismatch");
    this.#recovery = { id: frame.recovery_id, head: frame.head, replayEvents: 0, replayBytes: 0, controlComplete: false };
    if (frame.mode === "snapshot") this.#ackRecovery();
    this.#emit();
  }
  async #replay(frame: ServerFrame<"replay_page">): Promise<void> {
    const recovery = this.#requireRecovery();
    if (frame.recovery_id !== recovery.id || frame.first_revision !== this.#requireControl().revision + 1) throw new V1ReplicaError("replay page is not exact-next");
    recovery.replayEvents += frame.events.length;
    recovery.replayBytes += encoder.encode(JSON.stringify(frame.events)).byteLength;
    if (recovery.replayEvents > MAX_REPLAY_EVENTS || recovery.replayBytes > MAX_REPLAY_BYTES) throw new V1ReplicaError("replay exceeds client bounds");
    for (const event of frame.events) {
      this.#control = await applyV1Event(this.#requireControl(), event);
      this.#rememberControlHead(this.#control.revision, this.#control.stateDigest);
      this.#rememberControlEvent(event);
      this.#notifyMediaPause(event);
    }
    this.#ackRecovery();
    this.#emit();
  }
  #completeRecovery(frame: ServerFrame<"recovery_complete">): void {
    const recovery = this.#requireRecovery();
    if (frame.recovery_id !== recovery.id || !sameHead(this.#control, frame.head) || !sameRawHead(recovery.head, frame.head)) throw new V1ReplicaError("recovery completed at the wrong head");
    recovery.controlComplete = true;
    this.#enterLiveIfReady();
  }
  #replaceProjection(frame: ServerFrame<"projection_snapshot">): void {
    if (this.#phase.phase !== "recovering" && this.#phase.phase !== "live") throw new V1ReplicaError("projection snapshot arrived in the wrong phase");
    if (frame.stream === "media") {
      const previous = this.#media?.items ?? [];
      this.#media = { projectionId: frame.projection_id, sequence: 0, items: frame.items.map(mediaItem) };
      this.#mediaEventEvidence.clear();
      for (const item of this.#media.items)
        this.#notifyRemotePublicationResumed(
          previous.find((candidate) => mediaKey(candidate) === mediaKey(item)),
          item,
        );
      if (!this.#mediaEnded()) this.#options.mediaPlane?.remotePublicationsChanged?.(this.#media?.items ?? []);
    } else {
      this.#presence = { projectionId: frame.projection_id, sequence: 0, items: frame.items.map(presenceItem) };
      this.#presenceEventEvidence.clear();
      this.#notifyRemoteParticipantsChanged();
    }
    this.#enterLiveIfReady();
    this.#emit();
  }
  #applyProjection(frame: ServerFrame<"projection_event">): void {
    this.#requireLive();
    if (frame.stream === "media") {
      if (this.#acceptProjectionDuplicate(this.#media, this.#mediaEventEvidence, frame)) return;
      const item = mediaItem(frame.item);
      const previous = this.#media?.items.find((candidate) => mediaKey(candidate) === mediaKey(item));
      this.#media = updateProjection(this.#media, frame.projection_id, frame.sequence, item, mediaKey);
      rememberBoundedEvidence(this.#mediaEventEvidence, frame.sequence, frameSignature(frame), MAX_PROJECTION_EVENT_EVIDENCE);
      this.#notifyRemotePublicationResumed(previous, item);
      if (!this.#mediaEnded() && item.participantId === this.#participantId && previous?.publicationId && previous.publicationId !== item.publicationId) {
        this.#options.mediaPlane?.localPublicationWithdrawn?.(previous.publicationId);
      }
      if (!this.#mediaEnded() && item.participantId !== this.#participantId && (previous?.enabled !== item.enabled || previous?.publicationId !== item.publicationId)) {
        this.#options.mediaPlane?.remotePublicationsChanged?.(this.#media?.items ?? []);
      }
    } else {
      if (this.#acceptProjectionDuplicate(this.#presence, this.#presenceEventEvidence, frame)) return;
      this.#presence = updateProjection(this.#presence, frame.projection_id, frame.sequence, presenceItem(frame.item), (item) => item.participantId);
      rememberBoundedEvidence(this.#presenceEventEvidence, frame.sequence, frameSignature(frame), MAX_PROJECTION_EVENT_EVIDENCE);
      this.#notifyRemoteParticipantsChanged();
    }
    this.#emit();
  }
  #notifyRemoteParticipantsChanged(): void {
    if (this.#presence && !this.#mediaEnded()) this.#options.mediaPlane?.remoteParticipantsChanged?.(this.#presence.items.filter((item) => item.state === "connected").map((item) => item.participantId));
  }
  #mediaEnded(): boolean {
    return this.#control?.status === "ended" || this.#phase.phase === "terminal";
  }
  #notifyRemotePublicationResumed(previous: V1MediaPublication | undefined, current: V1MediaPublication): void {
    if (this.#mediaEnded()) return;
    if (previous?.enabled === false && current.enabled && current.publicationId && current.participantId !== this.#participantId) {
      this.#options.mediaPlane?.remotePublicationResumed?.(current.publicationId);
    }
  }
  #requestResult(frame: V1DirectedRequestResult): void {
    this.#requireLive();
    const deferred = this.#requests.get(frame.request_id);
    if (!deferred) return;
    this.#requests.delete(frame.request_id);
    resolveDeferred(deferred, frame);
  }
  #directedRequest(frame: V1DirectedRequest): void {
    this.#requireLive();
    if (frame.expires_at_ms <= this.#now()) return;
    this.#send({ type: "request_ack", request_id: frame.request_id });
    for (const listener of this.#requestListeners) listener(frame);
  }
  #enterLiveIfReady(): void {
    if (!this.#recovery?.controlComplete || !this.#media || !this.#presence) return;
    this.#recovery = null;
    this.#phase = { phase: "live" };
    this.#closes.recovered();
    this.#startFocusReporting();
    this.#connectStartedAt = null;
    this.#connectFailure = undefined;
    this.#liveSince = this.#now();
    if (this.#entryPending && this.#extensions.entryConfirmation) this.#send({ type: "entered" });
    this.annotation.enterLive(this.#extensions.annotation, this.#extensions.annotationBurnIn);
    this.documentAnnotation.enterLive(this.#extensions.documentAnnotation);
    this.presenting.enterLive(this.#extensions.presenting);
    this.#commandScheduler.enterLive();
    this.#liveTargets.enterLive();
    this.#startNoticeProbe();
    this.#emit();
  }
  #ackRecovery(): void {
    const recovery = this.#requireRecovery();
    const control = this.#requireControl();
    this.#send({ type: "recovery_ack", recovery_id: recovery.id, revision: control.revision, state_digest: control.stateDigest });
  }
  #ackHeadIsProven(ack: Extract<V1CommandResult, { readonly outcome: "committed" | "satisfied" }>): boolean {
    // A validated authoritative snapshot includes every earlier committed revision.
    // Stored duplicate receipts keep their original head, even after it is superseded.
    return (this.#snapshotRevision !== null && ack.revision < this.#snapshotRevision) || this.#controlHeads.get(ack.revision) === ack.state_digest;
  }
  #rememberControlHead(revision: number, digest: string): void {
    this.#controlHeads.set(revision, digest);
    if (this.#controlHeads.size <= MAX_REPLAY_EVENTS) return;
    const oldest = this.#controlHeads.keys().next().value;
    if (oldest !== undefined) this.#controlHeads.delete(oldest);
  }
  #rememberControlEvent(event: ServerFrame<"event">): void {
    rememberBoundedEvidence(this.#controlEvents, event.revision, frameSignature(event), MAX_REPLAY_EVENTS);
  }
  #acceptProjectionDuplicate<T>(projection: V1Projection<T> | null, evidence: ReadonlyMap<number, string>, frame: ServerFrame<"projection_event">): boolean {
    if (!projection || frame.projection_id !== projection.projectionId || frame.sequence > projection.sequence) return false;
    if (evidence.get(frame.sequence) !== frameSignature(frame)) throw new V1ReplicaError("conflicting or unprovable duplicate projection event");
    return true;
  }
  #disconnected(socket: V1Socket, retryNow = false): void {
    if (socket !== this.#socket) return;
    this.#socket = null;
    this.#dial.cancel();
    this.#recovery = null;
    this.#clearNoticeProbe();
    this.#liveTargets.disconnect("disconnected_before_delivery");
    this.#commandScheduler.disconnect();
    this.#media = null;
    this.#presence = null;
    this.#focusCleanup?.();
    this.#focusCleanup = null;
    this.#options.mediaPlane?.remotePublicationsChanged?.([], this.#mediaEnded() ? "available" : "unavailable");
    this.#rejectRequests("disconnected_before_delivery");
    this.#collaborationState.disconnect("disconnected_before_delivery");
    disconnectV1Extensions(this.#replicas, this.#phase.phase === "terminal");
    // A socket live for 10 s ended a stable session, so the next drop (a deploy) redials fast; a sooner drop is a connect-then-close loop that keeps backing off.
    if (this.#liveSince !== null) this.#reconnectAttempt = this.#now() - this.#liveSince >= STABLE_LIVE_MS || this.#options.reconnectDelayMs !== undefined ? 0 : Math.max(this.#reconnectAttempt, FAST_RECONNECT_ATTEMPTS);
    this.#liveSince = null;
    if (!this.#started || this.#phase.phase === "terminal") return;
    this.#phase = { phase: "connecting" };
    this.#emit();
    if (!this.#transportAvailable) return;
    this.#timers.cancel("reconnect");
    if (retryNow) {
      this.#timers.schedule("reconnect", () => this.#connect(), 0);
      return;
    }
    const configuredDelay = this.#options.reconnectDelayMs;
    // Cover brief service restarts without a growing gap; sustained failures
    // still back off, and explicitly configured retry policies are unchanged.
    const exponentialAttempt = configuredDelay === undefined ? Math.max(0, this.#reconnectAttempt - FAST_RECONNECT_ATTEMPTS + 1) : this.#reconnectAttempt;
    const baseDelay = configuredDelay === 0 ? 0 : Math.min(MAX_RECONNECT_DELAY_MS, (configuredDelay ?? DEFAULT_RECONNECT_DELAY_MS) * 2 ** Math.min(exponentialAttempt, 5));
    // A Sync restart drops every client at once; ±20% jitter spreads the default retries apart.
    const delay = configuredDelay === undefined ? Math.round(baseDelay * (0.8 + 0.4 * Math.random())) : baseDelay;
    this.#reconnectAttempt += 1;
    this.#timers.schedule("reconnect", () => this.#connect(), delay);
  }
  #recover(reason: string, retryNow = false): void {
    const socket = this.#socket;
    if (!socket) return;
    socket.close(CLIENT_RESTART_CLOSE_CODE, reason);
    this.#disconnected(socket, retryNow);
  }
  /**
   * A Sync that predates the session ID rejects any hello with an unknown `baggage` field before welcome. The first
   * rejection marks that server as baggage-rejecting, so the retry and every later reconnect send the hello without it.
   */
  #baggageRejected(socket: V1Socket): boolean {
    if (this.#baggageHelloSocket !== socket) return false;
    this.#baggageHelloSocket = null;
    baggageRejectingServers.add(this.#options.url);
    return true;
  }
  #recoverDigestMismatch(): void {
    const now = this.#clock().now();
    if (this.#lastDigestRecoveryAt !== null && now - this.#lastDigestRecoveryAt < DIGEST_RECOVERY_COOLDOWN_MS) {
      this.#failDigestRecovery();
      return;
    }
    this.#lastDigestRecoveryAt = now;
    this.#diagnostic({ event: "recovery_attempt", mechanism: "sync_digest" });
    this.#snapshotRecoveryRequested = true;
    this.#control = null;
    this.#snapshotRevision = null;
    this.#controlHeads.clear();
    this.#controlEvents.clear();
    this.#recover("state_digest_mismatch");
  }
  #finishDigestRecovery(): void {
    if (!this.#snapshotRecoveryRequested) return;
    this.#snapshotRecoveryRequested = false;
    this.#diagnostic({ event: "recovery_succeeded", mechanism: "sync_digest", outage_ms: this.#clock().now() - (this.#lastDigestRecoveryAt ?? 0) });
  }
  #failDigestRecovery(): void {
    this.#diagnostic({ event: "recovery_attempt", mechanism: "sync_digest", outcome: "failed" });
    this.#phase = { phase: "terminal", terminalReason: "state_digest_recovery_failed" };
    this.#timers.cancel("reconnect");
    this.#commandScheduler.stop("state_digest_recovery_failed");
    const socket = this.#socket;
    socket?.close(CLIENT_RESTART_CLOSE_CODE, "state_digest_recovery_failed");
    if (socket) this.#disconnected(socket);
    this.#emit();
  }
  #handleLifecycle(event: "online" | "offline" | "active" | "inactive"): void {
    if (event === "online" || event === "offline") this.#online = event === "online";
    else this.#active = event === "active";
    this.#transportAvailable = this.#online && this.#active;
    if (!this.#transportAvailable) {
      const socket = this.#socket;
      if (socket) {
        socket.close(CLIENT_RESTART_CLOSE_CODE, "lifecycle unavailable");
        this.#disconnected(socket);
      }
    } else this.#connect();
  }
  #rejectEphemeral(code: string): void {
    this.#rejectRequests(code);
    this.#liveTargets.disconnect(code);
  }
  #rejectRequests(code: string): void {
    for (const deferred of this.#requests.values()) rejectDeferred(deferred, new V1SyncError(code, code));
    this.#requests.clear();
  }
  #sendIfLive(frame: SyncV1ClientFrame): void {
    if (this.#phase.phase === "live") this.#send(frame);
  }
  #send(frame: SyncV1ClientFrame): void {
    this.#socket?.send(encodeV1ClientFrame(frame));
  }
  #requireLive(): void {
    if (this.#phase.phase !== "live") throw new V1ReplicaError("live frame arrived before four-stream recovery completed");
  }
  #requireControl(): V1ControlState {
    if (!this.#control) throw new V1ReplicaError("control replica is unavailable");
    return this.#control;
  }
  #requireRecovery(): Recovery {
    if (!this.#recovery || this.#phase.phase !== "recovering") throw new V1ReplicaError("recovery frame arrived outside recovery");
    return this.#recovery;
  }
  #assertCapacity(): void {
    this.#commandScheduler.assertCapacity(this.#liveTargets.pendingCount + this.#requests.size);
  }
  #nextRequestId(): string {
    return this.#options.requestIds?.next() ?? crypto.randomUUID();
  }
  #clock(): NonNullable<V1SyncClientOptions["clock"]> {
    return (
      this.#options.clock ?? {
        now: Date.now,
        setTimeout: (callback, milliseconds) => globalThis.setTimeout(callback, milliseconds),
        clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
      }
    );
  }
  #now(): number {
    return this.#clock().now();
  }
  #subscribeMediaPlane(mediaPlane: ClientMediaPlane | undefined): void {
    if (!mediaPlane) return;
    try {
      this.#unsubscribeLocalMedia = mediaPlane.observeLocalPublications((publications) => this.#replaceMediaPlanePublications("local", publications));
      this.#unsubscribeRemoteMedia = mediaPlane.observeRemotePublications((publications) => this.#replaceMediaPlanePublications("remote", publications));
    } catch {
      this.#unsubscribeMediaPlane();
      this.#started = false;
      throw new V1SyncError("unable to observe the client MediaPlane", "media_plane_unavailable");
    }
  }
  #unsubscribeMediaPlane(): void {
    this.#unsubscribeLocalMedia?.();
    this.#unsubscribeRemoteMedia?.();
    this.#unsubscribeLocalMedia = undefined;
    this.#unsubscribeRemoteMedia = undefined;
  }
  #replaceMediaPlanePublications(kind: "local" | "remote", publications: readonly V1MediaPublication[]): void {
    if (publications.length > SyncProtocolLimits.projectionMaxItems || !publications.every(validMediaPublication)) return;
    const copy = publications.map(copyPublication);
    if (kind === "local") {
      this.#localPublications = copy;
      this.#liveTargets.updateFromPublications(this.#localPublications);
    } else {
      this.#remotePublications = copy;
    }
    this.#emit();
  }
  #diagnostic(event: TransportDiagnostic): void {
    try {
      this.#options.onDiagnostic?.(event);
    } catch {
      /* Observers cannot interrupt the transport. */
    }
  }
  #startNoticeProbe(): void {
    this.#clearNoticeProbe();
    this.#watch.restart();
    this.#health = new V1SyncHealth();
    this.#sendPing();
    const tick = () => {
      if (this.#phase.phase !== "live") return;
      this.#observeHealth(() => this.#health.check(this.#now()));
      if (!this.#sendPing()) return;
      this.#timers.schedule("noticeProbe", tick, SYNC_HEALTH_BUDGET.probeIntervalMs);
    };
    this.#timers.schedule("noticeProbe", tick, SYNC_HEALTH_BUDGET.probeIntervalMs);
    this.#timers.schedule("notice", () => this.#observeHealth(() => this.#health.check(this.#now())), SYNC_HEALTH_BUDGET.degradedAfterMs);
  }
  // The link watch times each ping, so every ping goes through here. A socket it calls dead is replaced through the normal reconnect.
  #sendPing(): boolean {
    if (!this.#watch.pinged()) {
      this.#reportSilence("failed");
      this.#recover("pings unanswered");
      return false;
    }
    this.#health.observePing(this.#now());
    this.#send({ type: "ping" });
    return true;
  }
  /** Reports a silence the person saw as "Reconnecting". `succeeded` means its answers came late, `failed` that the socket was replaced. */
  #reportSilence(outcome: "succeeded" | "failed"): void {
    const { ms, pings } = this.#watch.silence();
    if (outcome === "succeeded" && ms < SYNC_HEALTH_BUDGET.recoveringAfterMs) return;
    this.#diagnostic({ event: "sync_heartbeat_gap", outcome, duration_ms: ms, attempt: pings, ...(this.#lastHeartbeatReplyAt === null ? {} : { heartbeat_gap_ms: this.#now() - this.#lastHeartbeatReplyAt }) });
  }
  #clearNoticeProbe(): void {
    this.#timers.cancel("notice");
    this.#timers.cancel("noticeProbe");
  }
  #selfCapabilities(): readonly V1Capability[] | undefined {
    return this.#control?.participants.find((participant) => participant.participantId === this.#participantId)?.capabilities;
  }
  /** The seat's role decides whether it receives the others' media, so the media plane learns of it with the control state. */
  #notifyRemoteMediaAllowed(): void {
    const capabilities = this.#selfCapabilities();
    if (!capabilities || this.#mediaEnded()) return;
    const allowed = capabilities.includes("subscribe");
    if (allowed === this.#remoteMediaAllowed) return;
    this.#remoteMediaAllowed = allowed;
    this.#options.mediaPlane?.remoteMediaAllowedChanged?.(allowed);
  }
  #emit(): void {
    if (this.#phase.phase === "terminal") disconnectV1Extensions(this.#replicas, true);
    this.#notifyRemoteMediaAllowed();
    const snapshot = this.getSnapshot();
    for (const listener of this.#listeners) listener(snapshot);
  }
}
