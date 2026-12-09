import { Effect, Fiber } from "effect";
import { describe, expect, it } from "vitest";
import type { ConnectionPorts } from "../connection";
import { V1SyncError } from "../sync/v1-error";
import type { TransportDiagnostic } from "../transport-diagnostics";
import { reportChatSend } from "./chat-send-report";
import { SpaceClientError } from "./errors";
import type { ChatAttachment, ErrorCode } from "./types";

const attachment = (byteLength: number): ChatAttachment => ({ attachmentId: `a-${byteLength}`, fileName: "secret-plan.pdf", mimeType: "application/pdf", byteLength });
const message = { clientMessageId: "6f3f1d0c-8a2b-4c1e-9d3a-2b7e5f4a1c90", text: "héllo", attachments: [attachment(1000), attachment(2500)] };

function reporter(phase: string | null = "live") {
  const rows: TransportDiagnostic[] = [];
  const connection = { getSnapshot: () => ({ state: "reconnecting" }), recordTransportDiagnostic: (row: TransportDiagnostic) => rows.push(row) } as never;
  const ports = () => (phase === null ? null : ({ sync: { getSnapshot: () => ({ connection: { phase } }) } } as unknown as ConnectionPorts));
  return { rows, report: reportChatSend(connection, ports, message) };
}
const failure = (code: ErrorCode) => new SpaceClientError({ code, recoverable: true, message: "nope" });

describe("chat_send telemetry", () => {
  it("records the send and how it settled, with its size and the call's state, never its text or file names", async () => {
    const { rows, report } = reporter();
    report.attempted();
    await Effect.runPromise(report.track("direct", Effect.succeed("sent")));
    expect(rows).toEqual([
      { event: "chat_send", op_id: message.clientMessageId, state: "reconnecting", phase: "live", text_bytes: 6, attachment_count: 2, attachment_bytes: 3500, outcome: "started", send_path: "direct" },
      expect.objectContaining({ event: "chat_send", op_id: message.clientMessageId, outcome: "succeeded", send_path: "direct", attempt: 1, duration_ms: expect.any(Number) }),
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/héllo|secret-plan/);
  });

  it.each([
    ["command.rejected", "command_rejected"],
    ["chat.payload_invalid", "invalid_payload"],
    ["connection.invalid_state", "invalid_state"],
    ["media.timeout", "internal_error"],
  ] as const)("names a %s failure as %s", async (code, telemetryCode) => {
    const { rows, report } = reporter("terminal");
    report.attempted();
    await Effect.runPromise(Effect.flip(report.track("direct", Effect.fail(failure(code)))));
    expect(rows.at(-1)).toMatchObject({ outcome: "failed", code: telemetryCode, phase: "failed", attempt: 1 });
  });

  it.each([
    ["attachment_not_ready", "attachment_not_ready"],
    ["disconnected_before_delivery", "disconnected_before_delivery"],
    ["some_new_code", "other"],
  ] as const)("names what Sync refused the send with, %s as %s, instead of the SDK's own code", async (raw, sendFailure) => {
    const { rows, report } = reporter();
    const send = Effect.fail(new V1SyncError(raw, raw)).pipe(Effect.mapError((cause) => report.failed(cause, failure("chat.payload_invalid"))));
    await Effect.runPromise(Effect.flip(report.track("queued", send)));
    expect(rows.at(-1)).toMatchObject({ outcome: "failed", send_failure: sendFailure });
    expect(rows.at(-1)).not.toHaveProperty("code");
  });

  it("counts a queued message the person discarded, or a send that was interrupted, as cancelled", async () => {
    const discarded = reporter(null);
    await Effect.runPromise(Effect.flip(discarded.report.track("queued", Effect.fail(failure("offline.discarded")))));
    expect(discarded.rows.map((row) => [row.outcome, row.send_path, row.attempt, row.phase, row.code])).toEqual([
      ["started", "queued", undefined, undefined, undefined],
      ["cancelled", "queued", 0, undefined, undefined],
    ]);

    const interrupted = reporter();
    const fiber = Effect.runFork(interrupted.report.track("direct", Effect.never));
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(interrupted.rows.at(-1)).toMatchObject({ outcome: "cancelled" });
  });
});
