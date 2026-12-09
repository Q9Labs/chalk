import type { ConnectionErrorCode, ConnectionState } from "./types";

type ReportedDiagnosticEventName =
  | "sync_dial_timeout"
  | "sync_connect_failed"
  | "connection_failed"
  | "state_changed"
  | "access_refreshed"
  | "access_refresh_failed"
  | "access_retry"
  | "recovery_attempt"
  | "recovery_succeeded"
  | "recovery_exhausted"
  | "cleanup_completed"
  | "cleanup_unconfirmed"
  | "space_join_span";

type ConnectionDiagnosticEventName = ReportedDiagnosticEventName | "transport_path";

export type ConnectionRecoveryMechanism = "ice_restart" | "media_reconnect" | "sync_reconnect" | "sync_digest" | "access_refresh";

export type ConnectionJoinTraceStep = "join" | "acquire_initial_media" | "access_initialize" | "create_media_client" | "create_sync_client" | "start_media" | "start_sync" | "wait_for_sync_live" | "confirm_entered";

type ConnectionJoinTraceOutcome = "started" | "succeeded" | "failed" | "cancelled";

export type ConnectionJoinTraceEvent = ConnectionDiagnostic & {
  readonly event: "space_join_span";
  readonly step: ConnectionJoinTraceStep;
  readonly spanId: string;
  readonly outcome: ConnectionJoinTraceOutcome;
};

type ConnectionJoinTraceSpan = {
  readonly spanId: string;
  readonly end: (input: ConnectionJoinTraceEnd) => void;
};

type ConnectionJoinTraceEnd = {
  readonly state: ConnectionState;
  readonly epoch: number;
  readonly outcome: Exclude<ConnectionJoinTraceOutcome, "started">;
  readonly code?: ConnectionErrorCode;
  readonly media?: import("../media/failure-diagnostics").MediaFailureDiagnostic & import("../media/failure-diagnostics").GrantedMedia;
};

export type ConnectionDiagnostic = {
  readonly media?: import("../media/failure-diagnostics").MediaFailureDiagnostic & import("../media/failure-diagnostics").GrantedMedia;
  readonly timestamp: number;
  readonly event: ConnectionDiagnosticEventName;
  readonly state: ConnectionState;
  readonly epoch: number;
  readonly attempt?: number;
  /** On the move to `leaving`: who started the Leave and what the page was doing. */
  readonly leave?: import("./types").LeaveFacts;
  readonly code?: ConnectionErrorCode;
  readonly step?: ConnectionJoinTraceStep;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly outcome?: ConnectionJoinTraceOutcome;
  readonly durationMs?: number;
  /** What a recovery did to bring the connection back. */
  readonly mechanism?: ConnectionRecoveryMechanism;
  /** How long the connection was down before the recovery that this event ends. */
  readonly outageMs?: number;
  readonly sync?: import("../sync/connect-diagnostics").SyncConnectDiagnostic;
  /** Which network path carried a plane, so a trial can compare the direct door with the Tunnel. */
  readonly transport?: import("../direct-path").TransportPath;
  readonly recovery?: {
    readonly reference: "connection.sync_recovery_exhausted" | "connection.media_recovery_exhausted";
    readonly attempts: number;
    readonly transport: import("../sync/connect-diagnostics").SyncRecoveryDiagnostic | null;
    readonly lastHeartbeatReplyAgoMs: number | null;
    readonly visibilityState: DocumentVisibilityState | null;
  };
};

export class ConnectionDiagnostics {
  readonly #limit: number;
  readonly #now: () => number;
  readonly #onEvent: ((event: ConnectionDiagnostic) => void) | undefined;
  readonly #events: ConnectionDiagnostic[] = [];
  #spanSequence = 0;

  constructor(options: { readonly now: () => number; readonly limit?: number; readonly onEvent?: (event: ConnectionDiagnostic) => void }) {
    this.#now = options.now;
    this.#limit = Math.max(1, Math.min(200, options.limit ?? 50));
    this.#onEvent = options.onEvent;
  }

  record(input: Omit<ConnectionDiagnostic, "timestamp">): void {
    const event = Object.freeze({ timestamp: this.#now(), ...input, ...(input.sync ? { sync: Object.freeze({ ...input.sync }) } : {}) });
    this.#events.push(event);
    if (this.#events.length > this.#limit) this.#events.splice(0, this.#events.length - this.#limit);
    try {
      this.#onEvent?.(event);
    } catch {
      // Diagnostics callbacks cannot affect Connection state or cleanup.
    }
  }

  recordRecoveryExhausted(input: {
    readonly state: ConnectionState;
    readonly epoch: number;
    readonly code: "sync_recovery_exhausted" | "media_recovery_exhausted";
    readonly attempts: number;
    readonly transport: import("../sync/connect-diagnostics").SyncRecoveryDiagnostic | null;
    readonly media?: ConnectionDiagnostic["media"];
    readonly grantedMedia: import("../media/failure-diagnostics").GrantedMedia;
  }): void {
    const { state, epoch, code, attempts, transport } = input;
    const media: ConnectionDiagnostic["media"] =
      input.media ??
      (code === "media_recovery_exhausted"
        ? {
            media_error_kind: "timeout",
            media_error_step: "peer_connection",
            ...input.grantedMedia,
          }
        : undefined);
    this.record({
      event: "recovery_exhausted",
      state,
      epoch,
      code,
      ...(media ? { media } : {}),
      recovery: {
        reference: `connection.${code}`,
        attempts,
        transport,
        lastHeartbeatReplyAgoMs: transport?.lastHeartbeatReplyAt == null ? null : Math.max(0, this.#now() - transport.lastHeartbeatReplyAt),
        visibilityState: typeof document === "undefined" ? null : document.visibilityState,
      },
    });
  }

  snapshot(): readonly ConnectionDiagnostic[] {
    return Object.freeze([...this.#events]);
  }

  startSpan(input: { readonly step: ConnectionJoinTraceStep; readonly state: ConnectionState; readonly epoch: number }): ConnectionJoinTraceSpan {
    const spanId = `space-join-span-${++this.#spanSequence}`;
    const startedAt = this.#now();
    let ended = false;
    this.record({ event: "space_join_span", state: input.state, epoch: input.epoch, step: input.step, spanId, outcome: "started" });

    return {
      spanId,
      end: (end) => {
        if (ended) return;
        ended = true;
        this.record({
          event: "space_join_span",
          state: end.state,
          epoch: end.epoch,
          step: input.step,
          spanId,
          outcome: end.outcome,
          durationMs: Math.max(0, this.#now() - startedAt),
          ...(end.code ? { code: end.code } : {}),
          ...(end.media ? { media: end.media } : {}),
        });
      },
    };
  }

  joinTrace(): readonly ConnectionJoinTraceEvent[] {
    return Object.freeze(this.#events.filter((event): event is ConnectionJoinTraceEvent => event.event === "space_join_span"));
  }
}

/** A diagnostic the telemetry schema can carry. A `transport_path` record stays with the client for a trial harness. */
export type ReportedConnectionDiagnostic = ConnectionDiagnostic & { readonly event: ReportedDiagnosticEventName };

export function isReportedDiagnostic(diagnostic: ConnectionDiagnostic): diagnostic is ReportedConnectionDiagnostic {
  return diagnostic.event !== "transport_path";
}
