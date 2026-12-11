import type { MediaSlice } from "./media-types";
import type { ChalkChatAttachment, ChalkChatMessage, ChalkChatReadReceipt, ChalkReaction, ChalkReactionEvent } from "../collaboration/types";
import type { ChalkWhiteboardDrawPermission, ChalkWhiteboardDrawPolicy, ChalkWhiteboardV1Failure } from "../whiteboard/types";
import type { ChatControllerEffects } from "./chat-controller";
import type { CallEvent } from "./call-events";
import type { MediaControllerEffects } from "./media-controller";
import type { OfflineActionsControllerEffects } from "./offline-actions";
import type { ParticipantsControllerEffects } from "./participants-controller";
import type { Participant, ParticipantsSlice } from "./participant-types";
import type { FocusControllerEffects } from "./focus-controller";
export type { ParticipantPresence, ParticipantFocus, Participant, AdmissionRequest, AdmissionPolicy, AdmissionPolicyTarget, ParticipantsSlice } from "./participant-types";
import type { ReactionsControllerEffects } from "./reactions-controller";
import type { RecordingControllerEffects } from "./recording-controller";
import type { WhiteboardControllerEffects } from "./whiteboard-controller";
import type { PresentingControllerEffects } from "./presenting-controller";
import type { PresentingSlice } from "../presenting/types";
import type { AgentsController, AgentsSlice } from "./agents-controller";
import type { PromiseController } from "./promise-facade";
import type { AccessContext, AccessReason } from "../access/context";
import type { AppTelemetry } from "../telemetry/app";
export type { AccessContext, AccessReason };
/** What `getAccess` resolves with: the server-minted grant, as the `Response` that carries it or its decoded JSON. */
export type AccessGrantSource = import("../access/grant").AccessGrant | Response | object;
export type GetAccess = (context: AccessContext) => Promise<AccessGrantSource>;
export type Logger = { readonly [Level in "debug" | "info" | "warn" | "error"]?: (message: string, attributes?: Readonly<Record<string, unknown>>) => void };
export type SpaceClientOptions = {
  readonly space: string;
  readonly getAccess: GetAccess;
  readonly baseUrl?: string;
  readonly logger?: Logger;
  /** Defaults to browser localStorage. Native consumers can supply a synchronous storage adapter. */
  readonly offlineActionsStorage?: import("./offline-actions-storage").OfflineActionsStorage;
};
export type JoinOptions = {
  readonly displayName?: string;
  readonly microphone?: boolean;
  readonly camera?: boolean;
  /** Devices picked before joining. The call captures from these instead of the browser defaults. */
  readonly microphoneDeviceId?: string;
  readonly cameraDeviceId?: string;
  readonly speakerDeviceId?: string;
  /** Joins with Data Saver already on, so the first pull asks for no more video than it allows. */
  readonly dataSaver?: import("../media").DataSaverMode;
};
export type ConnectionStatus = "idle" | "joining" | "live" | "reconnecting" | "leaving" | "left" | "failed";
export type Capability = import("../sync/v1-types").V1Capability;
export type ErrorCode =
  | "access.invalid"
  | "access.unavailable"
  | "chat.cursor_reset_required"
  | "chat.payload_invalid"
  | "client.internal_error"
  | "collaboration.unavailable"
  | "command.rate_limited"
  | "command.rejected"
  | "connection.invalid_state"
  | "connection.join_cleanup_unconfirmed"
  | "connection.leave_unconfirmed"
  | "connection.media_recovery_exhausted"
  | "connection.media_start_failed"
  | "connection.state_digest_recovery_failed"
  | "connection.sync_recovery_exhausted"
  | "connection.sync_start_failed"
  | "connection.sync_hello_timeout"
  | "environment.unsupported"
  | "episode.ended"
  | "media.permission_denied"
  | "media.device_not_found"
  | "media.device_busy"
  | "media.device_constraint_invalid"
  | "media.capture_failed"
  | "media.request_invalid"
  | "media.timeout"
  | "offline.discarded"
  | "participant.invalid"
  | "reaction.invalid"
  | "whiteboard.unavailable";
export type ClientFailure = {
  readonly code: ErrorCode;
  readonly recoverable: boolean;
  readonly message: string;
  /** Set on `media.permission_denied` when the browser says the operating system refused capture. */
  readonly permissionBlock?: "system";
  /** Set when a join went ahead without these devices because the browser would not open them. */
  readonly devices?: readonly ("microphone" | "camera")[];
  readonly sync?: import("../sync/connect-diagnostics").SyncConnectDiagnostic;
  /** Set when Chalk's own media signalling answered with a refusal (HTTP 4xx): the failure is ours, not the person's network. */
  readonly mediaHttpStatus?: number;
  /** Set when media startup timed out or failed while ICE was connecting. */
  readonly mediaIceFailure?: true;
  /** Set when a chat file upload failed: where it broke, and the storage HTTP status when storage answered. */
  readonly uploadFailure?: { readonly kind: import("../chat-files/types").ChatUploadFailureKind; readonly httpStatus?: number };
};
export type EpisodeSummary = {
  readonly id: string;
  readonly startedAt: string | null;
  readonly deadline: string | null;
};
export type ConnectionSlice = {
  readonly status: ConnectionStatus;
  /** Pong health; degradation keeps the public status live and controls usable. */
  readonly syncHealth?: import("../sync/v1-health").SyncHealth;
  readonly serverDrain?: boolean; // Reconnecting only because Sync restarted or drained for a deploy; media keeps flowing.
  readonly episode: EpisodeSummary | null;
  readonly lastError: ClientFailure | null;
  /** The Episode ended while this person was in it. */ readonly episodeEnded: boolean;
  readonly episodeEndReason?: import("../sync/v1-types").V1ControlState["endReason"];
  /** The server removed this person from the call; a person's own leave never sets this. */
  readonly removedByHost: boolean;
  /** The server let this person's seat go after the connection was lost; a person's own leave never sets this. */
  readonly timedOut: boolean;
  /** While joining, the call waits for room to start: how long it has waited and how long until it asks again. */ readonly capacityWait?: import("../access/capacity-wait").CapacityWait;
};
export type SelfSlice = {
  readonly participantId: string | null;
  /** Verified person association, including before this seat confirms entry. */
  readonly identityId?: string;
  readonly displayName: string | null;
  readonly role: string | null;
  readonly capabilities: readonly Capability[];
  readonly handRaised: boolean;
  readonly can: (capability: Capability) => boolean;
};
export type { IncomingMediaRequest, LocalMedia, MediaDevice, MediaSlice, RemoteMedia, ScreenShareCapture, ScreenShareOptions, ScreenShareSurface } from "./media-types";
export type { AudioContextObservation, AudioElementObservation, AudioPlaybackSlice } from "./audio-playback";
export type ChatAttachment = ChalkChatAttachment;
export type ChatMessage = ChalkChatMessage;
export type ChatReactionInput = import("../collaboration/types").ChalkChatReactionInput;
export type ChatReaction = import("../collaboration/types").ChalkChatReaction;
export type ChatReactions = import("../collaboration/types").ChalkChatReactions;
export type ChatReadReceipt = ChalkChatReadReceipt;
export type OfflineActionKind = "chat_message" | "chat_reaction" | "hand_raise" | "hand_lower";
export type OfflineActionsPolicy = "ask" | "send" | "discard";
export type OfflineAction = {
  readonly id: string;
  readonly kind: OfflineActionKind;
  readonly text: string | null;
  readonly queuedAt: number;
};
/** Actions taken while reconnecting. `decisionNeeded` is true once the connection is live and the policy is `ask`. */
export type OfflineSlice = {
  readonly pending: readonly OfflineAction[];
  readonly decisionNeeded: boolean;
  readonly policy: OfflineActionsPolicy;
  readonly notice?: string;
};
export type PendingChatSend = {
  readonly clientMessageId: string;
  readonly text: string;
  readonly attachments: readonly ChatAttachment[];
  readonly status: "queued" | "sending" | "failed";
  readonly error: ClientFailure | null;
};
export type ChatSlice = {
  readonly status: "idle" | "loading" | "ready" | "failed";
  readonly messages: readonly ChatMessage[];
  readonly pendingSends: readonly PendingChatSend[];
  readonly readReceipts: readonly ChatReadReceipt[];
  readonly unreadCount: number;
  readonly pagination: {
    readonly cursor: string | null;
    readonly hasOlder: boolean;
    readonly historyTruncated: boolean;
  };
  readonly lastError: ClientFailure | null;
};
export type Reaction = ChalkReaction;
export type ActiveReaction = ChalkReactionEvent;
export type ReactionsSlice = {
  readonly active: readonly ActiveReaction[];
};
export type Recording = {
  readonly recordingId: string;
  readonly status: "starting" | "recording" | "stopping" | "stopped" | "failed";
  readonly failureCode: string | null;
};
export type RecordingSlice = {
  readonly current: Recording | null;
};
export type WhiteboardSlice = {
  readonly uploadsAvailable?: boolean;
  readonly open: boolean;
  readonly engine: {
    readonly status: "unsubscribed" | "loading" | "ready" | "recovering" | "failed";
    readonly sceneId: string | null;
    readonly revision: string | null;
    readonly presenting: boolean;
    readonly presenterId?: string | null;
    readonly error: ChalkWhiteboardV1Failure | null;
  };
  /** Who can draw, as Sync last told this person. `canDraw` is false until the board subscription is live. */
  readonly access: {
    readonly canDraw: boolean;
    readonly policy: ChalkWhiteboardDrawPolicy | null;
    readonly permissions: readonly ChalkWhiteboardDrawPermission[];
  };
};
export type SpaceSnapshot = {
  readonly connection: ConnectionSlice;
  readonly self: SelfSlice;
  readonly participants: ParticipantsSlice;
  readonly media: MediaSlice;
  readonly chat: ChatSlice;
  readonly reactions: ReactionsSlice;
  readonly recording: RecordingSlice;
  readonly whiteboard: WhiteboardSlice;
  readonly presenting: PresentingSlice;
  /** Agent cards and private messages this participant may see. */
  readonly agents: AgentsSlice;
  readonly offline: OfflineSlice;
};
export type ChatSendInput = {
  readonly text: string;
  readonly attachments?: readonly ChatAttachment[];
};
export type MediaRequestKind = "microphone" | "camera";
export type ChatUploadFile =
  | {
      readonly name: string;
      readonly type: string;
      readonly size: number;
      readonly arrayBuffer: () => Promise<ArrayBuffer>;
    }
  | {
      readonly fileName: string;
      readonly mimeType: string;
      readonly bytes: ArrayBuffer;
    };
export type ChatUploadOptions = {
  /** Called as the file's bytes reach storage, with the share sent so far from 0 to 1. */
  readonly onProgress?: (fraction: number) => void;
};
export type CameraPreview = {
  readonly track: MediaStreamTrack;
  readonly release: () => void;
};
export type MediaController = PromiseController<Omit<MediaControllerEffects, "configure" | "consumeOwnMicrophoneOff" | "dispose">>;
export type ChatFilesController = PromiseController<Pick<ChatControllerEffects, "upload" | "url" | "resolveUrl">>;
export type ChatController = PromiseController<Omit<ChatControllerEffects, "upload" | "url" | "resolveUrl" | "dispose">> & {
  readonly files: ChatFilesController;
};
export type OfflineController = PromiseController<Omit<OfflineActionsControllerEffects, "dispose">>;
export type FocusController = PromiseController<Omit<FocusControllerEffects, "dispose">>;
export type ParticipantsController = PromiseController<Omit<ParticipantsControllerEffects, "dispose">>;
export type ReactionsController = PromiseController<Omit<ReactionsControllerEffects, "dispose">>;
export type RecordingController = PromiseController<Omit<RecordingControllerEffects, "dispose">>;
export type WhiteboardController = PromiseController<Omit<WhiteboardControllerEffects, "dispose">>;
export type PresentingController = PromiseController<Omit<PresentingControllerEffects, "dispose">>;
export type ClientEventMap = {
  readonly participantJoined: {
    readonly participant: Participant;
  };
  readonly participantLeft: {
    readonly participant: Participant;
  };
  readonly focusChanged: { readonly participant: Participant };
  readonly episodeEnded: {
    readonly episode: EpisodeSummary | null;
    readonly reason?: ConnectionSlice["episodeEndReason"];
  };
  readonly screenShareStarted: {
    readonly participantId: string;
  };
  readonly screenShareStopped: {
    readonly participantId: string;
  };
  readonly error: {
    readonly error: import("./errors").SpaceClientError;
  };
  /** One thing a UI may announce, computed once here so every UI agrees on what counts. */
  readonly callEvent: {
    readonly event: CallEvent;
  };
};
export type ClientEventName = keyof ClientEventMap;
export type ClientEventHandler<TEvent extends ClientEventName> = (event: ClientEventMap[TEvent]) => void;
export type SpaceClient = {
  readonly media: MediaController;
  readonly chat: ChatController;
  readonly participants: ParticipantsController;
  readonly focus: FocusController;
  readonly reactions: ReactionsController;
  readonly recording: RecordingController;
  readonly whiteboard: WhiteboardController;
  readonly presenting: PresentingController;
  readonly agents: AgentsController;
  readonly offline: OfflineController;
  readonly telemetry: AppTelemetry;
  readonly join: (options?: JoinOptions) => Promise<void>;
  readonly leave: (options?: import("../connection/types").LeaveOptions) => Promise<void>;
  /** Frees the camera, microphone and connections. Leaves first unless already left, logs a failed leave, and does nothing the second time. */
  readonly close: () => Promise<void>;
  /** Frees the same resources without leaving. Use `close` unless the participant is already gone. */
  readonly dispose: () => void;
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => SpaceSnapshot;
  readonly endEpisode: () => Promise<void>;
  readonly extendEpisode: (minutes: number) => Promise<void>;
  readonly on: <TEvent extends ClientEventName>(event: TEvent, handler: ClientEventHandler<TEvent>) => () => void;
};
