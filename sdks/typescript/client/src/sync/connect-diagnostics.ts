/** Transport facts only. No URLs, close reasons, payloads, or identities. */
export type SyncRecoveryDiagnostic = {
  readonly socketAttempts: number;
  readonly socketCloses: readonly { readonly code: number; readonly wasClean: boolean | null }[];
  readonly omittedSocketCloses: number;
  readonly lastHeartbeatReplyAt: number | null;
};

/** Browsers expose only upgrade/open and hello, never DNS/TCP/TLS progress. */
export type SyncConnectDiagnostic = {
  readonly stage: "upgrade" | "hello";
  readonly opened: boolean;
  readonly closeCode: number | null;
  readonly closeReason: string | null;
  readonly durationMs: number;
  /** One-based socket attempt since Sync start; absent in older SDK evidence. */
  readonly attempt?: number;
  /** Total sockets started when the join failed, including a pending replacement. */
  readonly attempts?: number;
  /** The host the socket dialled: no scheme, path, query or credentials. */
  readonly host?: string;
};

// Peer text is untrusted and can echo credentials. Retain only protocol-owned reasons.
const SAFE_REASONS = new Set([
  "hello timeout",
  "invalid token",
  "policy violation",
  "dependency unavailable",
  "server draining",
  "heartbeat timeout",
  "normal",
  "transport error",
  "authentication failed",
  "access rejected",
  "delivery recovery required",
  "space action delivery recovery required",
  "text frames only",
  "unsupported protocol",
  "invalid frame",
  "WebSocket dial timeout",
  "lifecycle transport deadline",
  "lifecycle unavailable",
  "invalid_frame",
  "state_digest_mismatch",
  "state_digest_recovery_failed",
  "terminal event acknowledged",
  "client stopped",
  "participant inactive",
  "terminal recovery",
]);
export function safeSyncCloseReason(reason: string | undefined): string | null {
  return reason ? (SAFE_REASONS.has(reason) ? reason : "redacted") : null;
}
/** The host of a Sync URL, lower-cased, or undefined when the URL does not parse. Only the host leaves the client. */
export function syncDialHost(url: string): string | undefined {
  try {
    // A fully qualified name may end in a dot; the host is the same without it.
    return new URL(url).host.toLowerCase().replace(/\.(?=:\d+$|$)/, "") || undefined;
  } catch {
    return undefined;
  }
}
/** Keep published error codes stable while separating upgrade from hello failures. */
export function syncConnectFailureCode(diagnostic: SyncConnectDiagnostic | undefined): "sync_start_failed" | "sync_hello_timeout" {
  return diagnostic?.stage === "upgrade" ? "sync_start_failed" : "sync_hello_timeout";
}
export function formatSyncConnectDiagnostic(diagnostic: SyncConnectDiagnostic): string {
  return `[${diagnostic.stage}; open=${diagnostic.opened ? 1 : 0}; close=${diagnostic.closeCode ?? "none"}; reason=${safeSyncCloseReason(diagnostic.closeReason ?? undefined) ?? "none"}; ${diagnostic.stage === "upgrade" && diagnostic.closeCode !== null ? "cause=closed_before_open; " : ""}${diagnostic.attempt === undefined ? "" : `attempt=${diagnostic.attempt}; `}${diagnostic.attempts === undefined ? "" : `attempts=${diagnostic.attempts}; `}${Math.round(diagnostic.durationMs)}ms]`;
}
/** The line a problem report always carries about a failure: its code, then the sync handshake detail when there is one. Neither holds personal data. */
export function formatFailureReference(failure: { readonly code: string; readonly sync?: SyncConnectDiagnostic } | null | undefined): string | undefined {
  if (!failure) return undefined;
  return "Error: " + failure.code + (failure.sync ? " " + formatSyncConnectDiagnostic(failure.sync) : "");
}
