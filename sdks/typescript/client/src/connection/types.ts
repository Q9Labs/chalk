const CONNECTION_STATES = ["idle", "joining", "live", "reconnecting", "leaving", "left", "failed"] as const;

/** Who started a Leave: the person at Chalk's own Leave control, the host's code, or the host closing the client. */
export type LeaveInitiator = "user" | "app" | "close";
/** The page when a Leave started: shown, hidden (another tab, a minimised window, an app in the background), or exiting after `pagehide`. */
export type PageState = "visible" | "hidden" | "exiting";
/** Options for `leave`. Pass `initiator: "user"` when the person pressed your own Leave control, so telemetry can tell a press from your code (`app`, the default). */
export type LeaveOptions = { readonly initiator?: Exclude<LeaveInitiator, "close"> };
/** A Leave's cause, in the shape the telemetry fields take. */
export type LeaveFacts = { readonly leave_initiator: LeaveInitiator; readonly page_state: PageState };

export type ConnectionState = (typeof CONNECTION_STATES)[number];

const CONNECTION_ACTIONS = [
  "join",
  "leave",
  "setMicrophoneEnabled",
  "setCameraEnabled",
  "startScreenShare",
  "stopScreenShare",
  "setHandRaised",
  "setDisplayName",
  "setAdmissionPolicy",
  "assignRole",
  "admitParticipant",
  "denyAdmission",
  "muteParticipant",
  "stopParticipantCamera",
  "stopParticipantScreenShare",
  "removeParticipant",
  "endEpisode",
  "extendEpisode",
  "sendReaction",
  "sendChatMessage",
  "retryChatMessage",
  "loadOlderChatMessages",
  "markChatRead",
  "requestUnmute",
  "requestStartCamera",
  "acceptMediaRequest",
  "declineMediaRequest",
] as const;

export type ConnectionActionName = (typeof CONNECTION_ACTIONS)[number];

const CONNECTION_ERROR_CODES = [
  "invalid_state",
  "invalid_access",
  "access_unavailable",
  "participant_limit_reached",
  "permission_denied",
  "device_not_found",
  "device_busy",
  "device_constraint_invalid",
  "media_capture_failed",
  "sync_start_failed",
  "state_digest_recovery_failed",
  "sync_hello_timeout",
  "media_start_failed",
  "join_cleanup_unconfirmed",
  "sync_recovery_exhausted",
  "media_recovery_exhausted",
  "command_rejected",
  "leave_unconfirmed",
  "episode_ended",
  "unsupported_environment",
  "internal_error",
  "collaboration_unavailable",
  "chat_cursor_reset_required",
  "rate_limited",
  "invalid_payload",
] as const;

export type ConnectionErrorCode = (typeof CONNECTION_ERROR_CODES)[number];

export type ConnectionFailure = {
  readonly code: ConnectionErrorCode;
  readonly action: ConnectionActionName | null;
  readonly recoverable: boolean;
  readonly message: string;
  readonly sync?: import("../sync/connect-diagnostics").SyncConnectDiagnostic;
  /** The HTTP status when Chalk's own media signalling refused the request. */
  readonly mediaHttpStatus?: number;
  /** Media startup timed out or failed while ICE was connecting. */
  readonly mediaIceFailure?: true;
  /** The devices a join could not open, when the join went ahead without them. */
  readonly devices?: readonly ("microphone" | "camera")[];
  /** The browser says the operating system refused capture. */
  readonly permissionBlock?: "system";
};

export class ConnectionError extends Error {
  readonly code: ConnectionErrorCode;
  readonly action: ConnectionActionName | null;
  readonly recoverable: boolean;

  readonly sync?: import("../sync/connect-diagnostics").SyncConnectDiagnostic;

  constructor(failure: ConnectionFailure, options?: ErrorOptions) {
    super(failure.message, options);
    this.name = "ConnectionError";
    this.code = failure.code;
    this.action = failure.action;
    this.recoverable = failure.recoverable;
    this.sync = failure.sync;
  }
}

export type ConnectionConnectionPhase = "idle" | "connecting" | "healthy" | "unresponsive" | "recovering" | "failed" | "stopped";
