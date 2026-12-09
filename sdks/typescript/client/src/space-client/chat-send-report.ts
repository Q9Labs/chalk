import { Cause, Effect, Exit, Option } from "effect";
import type { ConnectionLifecycleCapability, ConnectionPorts } from "../connection";
import { V1SyncError } from "../sync/v1-error";
import type { TransportDiagnostic } from "../transport-diagnostics";
import { CONNECTION_ERROR_CODE_MAP } from "./errors";
import type { ChatAttachment, ErrorCode } from "./types";

type Reporter = Pick<ConnectionLifecycleCapability, "getSnapshot" | "recordTransportDiagnostic">;
type TelemetryCode = NonNullable<TransportDiagnostic["code"]>;
type SendFailure = NonNullable<TransportDiagnostic["send_failure"]>;

const TELEMETRY_CODES = new Map<string, TelemetryCode>([...Object.entries(CONNECTION_ERROR_CODE_MAP).map(([code, error]) => [error, code as TelemetryCode] as const), ["chat.payload_invalid", "invalid_payload"]]);
/** What Sync itself refuses a chat message with, and the disconnect that drops one Sync never acknowledged. */
const SEND_FAILURES: ReadonlySet<string> = new Set<SendFailure>([
  "capability_denied",
  "invalid_payload",
  "rate_limited",
  "overloaded",
  "episode_ended",
  "participant_stale",
  "client_message_id_conflict",
  "attachment_not_found",
  "attachment_not_ready",
  "attachment_already_claimed",
  "attachment_quota_exceeded",
  "dependency_unavailable",
  "disconnected_before_delivery",
]);
const sendFailureOf = (cause: unknown): SendFailure | undefined => (cause instanceof V1SyncError ? (SEND_FAILURES.has(cause.code) ? (cause.code as SendFailure) : "other") : undefined);
const codeOf = (error: unknown): ErrorCode | undefined => (typeof error === "object" && error !== null && "code" in error ? (error.code as ErrorCode) : undefined);
/** The Sync phase as the telemetry vocabulary names it: a terminal Sync is a failed one. */
const syncPhase = (ports: ConnectionPorts | null): TransportDiagnostic["phase"] => {
  const phase = ports?.sync.getSnapshot().connection.phase;
  return phase === "terminal" ? "failed" : phase;
};
const utf8Bytes = (text: string): number => new TextEncoder().encode(text).byteLength;

/** How a send settled, and why it failed: Sync's own refusal when there was one, otherwise the SDK's code. */
function settlement(exit: Exit.Exit<unknown, unknown>, sendFailure: SendFailure | undefined): Pick<TransportDiagnostic, "outcome" | "code" | "send_failure"> {
  if (Exit.isSuccess(exit)) return { outcome: "succeeded" };
  if (sendFailure) return { outcome: "failed", send_failure: sendFailure };
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
  if (error === undefined || codeOf(error) === "offline.discarded") return { outcome: "cancelled" };
  return { outcome: "failed", code: TELEMETRY_CODES.get(codeOf(error) ?? "") ?? "internal_error" };
}

/**
 * Reports one chat send as `chat_send` rows: `started` when it is sent, then how it settled, joined by the message's client
 * id. Each row says what the call and Sync were doing and how big the message was, never its text or file names, and a
 * failure names what Sync refused it with, so a message or attachment that got lost shows up in the call's evidence.
 */
export function reportChatSend(connection: Reporter, ports: () => ConnectionPorts | null, message: { readonly clientMessageId: string; readonly text: string; readonly attachments: readonly ChatAttachment[] }) {
  const size = { text_bytes: utf8Bytes(message.text), attachment_count: message.attachments.length, attachment_bytes: message.attachments.reduce((total, attachment) => total + attachment.byteLength, 0) };
  let attempts = 0;
  let sendFailure: SendFailure | undefined;
  const record = (row: Pick<TransportDiagnostic, "outcome" | "code" | "send_failure" | "duration_ms" | "send_path" | "attempt">) =>
    connection.recordTransportDiagnostic({ event: "chat_send", op_id: message.clientMessageId, state: connection.getSnapshot().state, phase: syncPhase(ports()), ...size, ...row });
  const settled = (sendPath: "direct" | "queued", startedAt: number, exit: Exit.Exit<unknown, unknown>) => record({ ...settlement(exit, sendFailure), send_path: sendPath, attempt: attempts, duration_ms: Date.now() - startedAt });
  return {
    /** Counts one hand-over of the message to Sync. */
    attempted: () => void attempts++,
    /** Keeps what Sync refused the send with, which the SDK's own error no longer says, and returns that error. */
    failed: <E>(cause: unknown, error: E): E => ((sendFailure = sendFailureOf(cause) ?? sendFailure), error),
    /** Records the send, then its outcome when `send` settles. */
    track: <A, E>(sendPath: "direct" | "queued", send: Effect.Effect<A, E>): Effect.Effect<A, E> =>
      Effect.suspend(() => {
        const startedAt = Date.now();
        record({ outcome: "started", send_path: sendPath });
        return send.pipe(Effect.onExit((exit) => Effect.sync(() => settled(sendPath, startedAt, exit))));
      }),
  };
}
