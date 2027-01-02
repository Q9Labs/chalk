import type { ParticipantEpisodeStatus } from "../generated/schemas";
import type { TransportPath } from "../direct-path";
import type { TelemetryOutbox } from "../telemetry/outbox";
import type { TelemetrySink } from "../telemetry/types";
import type { TransportDiagnostic } from "../transport-diagnostics";
import type { ClientMediaPlane, SFUBootstrap, ConnectionMediaSnapshot } from "../media";
import type { ChalkChatFileTransport } from "../chat-files";
import type { V1AdmissionTarget, V1AssignableRole, V1CommandResult, V1EpisodeSnapshot, V1SelfMediaTargetResult } from "../sync";
import type { LinkJudge } from "../sync/link-watch";
import type { V1CollaborationClient, V1DirectedRequest, V1DirectedRequestResult, V1MediaPause } from "../sync/v1-types";
import type { ChalkWhiteboardSummary, ChalkWhiteboardV1ClientOptions, ChalkWhiteboardV1Transport } from "../whiteboard/types";
import type { ParsedAccessGrant, ParticipantMediaAccess } from "../access/grant";
import type { ConnectionAccessReason, ConnectionAccessRequest } from "../access/context";
import { Context, Layer } from "effect";
export type { ConnectionAccessReason, ConnectionAccessRequest };
export type ConnectionAccessProvider = (request?: ConnectionAccessRequest) => ParsedAccessGrant | Promise<ParsedAccessGrant>;
type ConnectionClock = {
  readonly now: () => number;
  /** Milliseconds that only move forward, such as `performance.now()`; times access expiry when the wall clock is off or set. */
  readonly monotonic?: () => number;
  readonly setTimeout: (callback: () => void, milliseconds: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
};
export type ConnectionMediaDevices = {
  /** The signal cancels post-capture preparation; native permission prompts may still resolve late. */
  readonly getUserMedia: (constraints: MediaStreamConstraints, signal?: AbortSignal) => Promise<MediaStream>;
  readonly getDisplayMedia: (constraints: DisplayMediaStreamOptions) => Promise<MediaStream>;
  /** Intrinsic frame size witnessed on this exact native capture before publishing. */
  readonly verifiedAnnotationCapture?: (track: MediaStreamTrack) => import("../screen-annotation").ScreenAnnotationFrameSize | undefined;
  readonly enumerateDevices?: () => Promise<readonly MediaDeviceInfo[]>;
  /** Lets the next capture ask the browser again for a device it refused. Called when the person acts, such as joining or turning a device on. */
  readonly allowRetry?: () => void;
  /**
   * Ends a local capture track and frees the capture behind it. Web stops the track. React Native also calls
   * `release()`, because `stop()` there only marks the track ended and the native capture stays open.
   */
  readonly releaseTrack: (track: MediaStreamTrack) => void;
  /**
   * An application-provided output sink selector. Browser capture APIs have no
   * global speaker switch, so an application that renders remote audio supplies the
   * element-specific implementation here.
   */
  readonly selectSpeaker?: (deviceId: string) => Promise<void>;
};
export type ConnectionSyncClient = V1CollaborationClient & {
  readonly annotation?: import("../screen-annotation/replica").AnnotationReplica;
  readonly documentAnnotation?: import("../screen-annotation/document-replica").DocumentAnnotationReplica;
  readonly presenting?: import("../presenting/replica").PresentingReplica;
  readonly agents?: import("../agents/link").AgentsLink;
  readonly start: () => Promise<void>;
  /** Confirms entry after Sync is live and media has started. Without it, Sync confirms the entry at hello. */
  readonly confirmEntered?: () => Promise<void>;
  readonly restartTransport?: () => void;
  /** Ends the wait before the next dial. A dial or a socket that is under way stays. */
  readonly dialNow?: () => void;
  readonly stop: () => void;
  readonly getSnapshot: () => V1EpisodeSnapshot;
  /** Judges whether a drop was proven short. Absent means unknown, which is treated as long. */
  readonly link?: LinkJudge;
  /** Whether the connected Sync advertised `media_off_reason`. Absent means no. */
  readonly offReasonNegotiated?: () => boolean;
  /** Tells the other guests how well this link carries the call. Does nothing when this Sync did not offer the extension. */
  readonly setConnectionQuality?: (quality: import("../media/link-quality").LinkTier) => void;
  readonly subscribe: (listener: (snapshot: V1EpisodeSnapshot) => void) => () => void;
  readonly leave: () => Promise<V1CommandResult>;
  readonly setMicrophoneEnabled: (enabled: boolean) => Promise<V1SelfMediaTargetResult>;
  readonly setCameraEnabled: (enabled: boolean) => Promise<V1SelfMediaTargetResult>;
  readonly setScreenShareEnabled: (enabled: boolean) => Promise<V1SelfMediaTargetResult>;
  readonly setHandRaised: (raised: boolean) => Promise<V1CommandResult>;
  readonly setDisplayName: (displayName: string) => Promise<V1CommandResult>;
  readonly setAdmissionPolicy: (policy: V1AdmissionTarget) => Promise<V1CommandResult>;
  readonly stepAway: (reason: "reading" | "notes" | "break") => Promise<V1CommandResult>;
  readonly returnFromStepAway: () => Promise<V1CommandResult>;
  readonly allowOtherTabs: (minutes: number) => Promise<V1CommandResult>;
  readonly endAllowance: () => Promise<V1CommandResult>;
  readonly assignRole: (participantId: string, role: V1AssignableRole) => Promise<V1CommandResult>;
  readonly admit: (admissionRequestId: string) => Promise<V1CommandResult>;
  readonly deny: (admissionRequestId: string) => Promise<V1CommandResult>;
  readonly muteParticipant: (participantId: string) => Promise<V1CommandResult>;
  readonly stopParticipantCamera: (participantId: string) => Promise<V1CommandResult>;
  readonly stopParticipantScreenShare: (participantId: string) => Promise<V1CommandResult>;
  readonly removeParticipant: (participantId: string) => Promise<V1CommandResult>;
  readonly startRecording: () => Promise<{
    readonly recordingId: string;
    readonly result: V1CommandResult;
  }>;
  readonly stopRecording: (recordingId: string) => Promise<V1CommandResult>;
  readonly endEpisode: () => Promise<V1CommandResult>;
  readonly extendEpisode: (minutes: number) => Promise<V1CommandResult>;
  readonly onMediaPause?: (listener: (pause: V1MediaPause) => void) => () => void;
  readonly onDirectedRequest: (listener: (request: V1DirectedRequest) => void) => () => void;
  readonly requestUnmute: (participantId: string) => Promise<V1DirectedRequestResult>;
  readonly requestStartCamera: (participantId: string) => Promise<V1DirectedRequestResult>;
};
export type ConnectionMediaClient = ClientMediaPlane & {
  /** Starts receiving immediately; resolves the optional initial publication policy before sending. */
  readonly start: (stream: MediaStream, beforePublish?: () => Promise<MediaStream>) => Promise<void>;
  readonly stop: () => void;
  readonly restart: (input: SFUBootstrap | ParticipantMediaAccess) => Promise<void>;
  readonly prepareLocalTrack: (source: "microphone" | "camera" | "screen" | "screen_audio", track: MediaStreamTrack) => void;
  readonly clearPreparedLocalTrack: (source: "microphone" | "camera" | "screen" | "screen_audio", options?: { readonly stopTrack?: boolean }) => Promise<void>;
  readonly getSnapshot: () => ConnectionMediaSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
};
export type ConnectionMediaFactoryInput = {
  readonly access: ParsedAccessGrant;
  readonly credential: () => Promise<string>;
  /** A fresh grant for the current media connection (no replacement); resolves to its media token. */
  readonly refreshCredential?: () => Promise<string>;
  readonly replaceMediaConnection?: (observedConnectionId: string) => Promise<ParticipantMediaAccess>;
  readonly traceparent?: string;
  readonly telemetry?: TelemetrySink;
  readonly onTransportDiagnostic?: (event: TransportDiagnostic) => void;
  readonly onTransportPath?: (path: TransportPath) => void;
  readonly onFailure: (error: unknown, mediaConnectionId?: string) => void;
  readonly onScreenEnded: () => void;
};
export type ConnectionSyncFactoryInput = {
  readonly access: ParsedAccessGrant;
  readonly token: (turnedAway?: boolean) => Promise<string>;
  readonly media: ConnectionMediaClient;
  readonly traceparent?: string;
  readonly telemetry?: TelemetrySink;
  readonly onTransportDiagnostic?: (event: TransportDiagnostic) => void;
  readonly onTransportPath?: (path: TransportPath) => void;
};
export type ConnectionWhiteboardFactoryInput = {
  readonly onWatchdogReplacement?: ChalkWhiteboardV1ClientOptions["onWatchdogReplacement"];
  readonly token: () => Promise<string>;
  readonly onSummary: (summary: ChalkWhiteboardSummary) => void;
  readonly onFilesChanged?: () => void;
};
export type ConnectionChatFileFactoryInput = {
  readonly token: () => Promise<string>;
};
export type ConnectionDependencies = {
  readonly clock: ConnectionClock;
  /** One per SDK client. Every observer records into it; nothing else sends telemetry. */
  readonly telemetry?: TelemetryOutbox;
  readonly getEpisodeStatus?: (access: ParsedAccessGrant, signal: AbortSignal) => Promise<ParticipantEpisodeStatus["status"]>;
  /** Whether this seat's presence lease ran out while its Episode goes on. Only a yes makes the call rejoin on its own. */
  readonly getSeatLapsed?: (access: ParsedAccessGrant, signal: AbortSignal) => Promise<boolean>;
  readonly cancelPendingAdmission?: (access: ParsedAccessGrant, signal: AbortSignal) => Promise<boolean>;
  readonly mediaDevices: ConnectionMediaDevices;
  readonly createMediaClient: (input: ConnectionMediaFactoryInput) => ConnectionMediaClient;
  readonly createSyncClient: (input: ConnectionSyncFactoryInput) => ConnectionSyncClient;
  readonly createChatFileTransport?: (input: ConnectionChatFileFactoryInput) => ChalkChatFileTransport | null;
  readonly createWhiteboardClient?: (input: ConnectionWhiteboardFactoryInput) => ChalkWhiteboardV1Transport | null;
  readonly subscribeForeground?: (listener: () => void) => () => void;
  /** Keeps the screen on until the returned release runs. Absent where the platform has no wake lock. */
  readonly holdScreenAwake?: () => () => void;
  /**
   * Browser-only identifier creation lives in the platform adapter. Lifecycle
   * and feature code consume this seam so Effect tests can be deterministic.
   */
  readonly createId?: () => string;
};
/**
 * The foreign browser and transport boundary used by Connection. The Layer is
 * deliberately small: all scheduling and state ownership stays in Effect
 * programs above this adapter.
 */
export class ConnectionPlatformService extends Context.Service<ConnectionPlatformService, ConnectionDependencies>()("@chalk/client/ConnectionPlatform") {}
export const makeConnectionPlatformLayer = (dependencies: ConnectionDependencies) => Layer.succeed(ConnectionPlatformService, dependencies);
/** A named alias makes fake platform Layers self-documenting in tests. */
export const makeFakeConnectionPlatformLayer = makeConnectionPlatformLayer;
