import { currentSessionId, formatFailureReference, lastFailedRequest, withRequestContext, type AppTelemetry, type SpaceClient } from "@q9labsai/chalk-client";
import { apiUrls } from "@q9labsai/chalk-client/effect";
import type { ChalkProps } from "@q9labsai/chalk-react";

const apiFetch = withRequestContext();
export type ReportProblem = NonNullable<ChalkProps["onReportProblem"]>;
type ReportConnection = Pick<ReturnType<SpaceClient["getSnapshot"]>["connection"], "lastError"> & { readonly status: string };

function failedRequestLine(): string {
  const failed = lastFailedRequest();
  return failed ? `${failed.journeyId} (HTTP ${failed.status})` : "none";
}

export function problemReporter({
  baseURL,
  tenantId,
  mediaProof,
  connection,
  telemetry,
}: {
  readonly telemetry?: Pick<AppTelemetry, "sessionId" | "problemReported">;
  readonly baseURL: string;
  readonly tenantId: string | undefined;
  readonly mediaProof: () => string | undefined;
  readonly connection: () => ReportConnection;
}): ReportProblem {
  return async ({ description, diagnostics, voiceNote, attachments }) => {
    const credential = mediaProof();
    const snapshot = connection();
    const reference = formatFailureReference(snapshot.lastError);
    if (!credential || !tenantId) throw new Error("Join the call before sending a report.");
    const fields = {
      description,
      // The error line holds no personal data and the call screens no longer print it, so every report carries it; the rest follows the "Include diagnostics" choice.
      ...(diagnostics === undefined && !reference
        ? {}
        : {
            diagnostics: [
              reference,
              ...(diagnostics === undefined
                ? []
                : [`Connection: ${snapshot.status}`, `App version: ${__APP_VERSION__}`, `Session: ${currentSessionId() ?? "none"}`, `Client session: ${telemetry?.sessionId || "none"}`, `Last failed request: ${failedRequestLine()}`, `Browser: ${navigator.userAgent.slice(0, 400)}`]),
            ]
              .filter(Boolean)
              .join("\n"),
          }),
    };
    const request = problemReportRequest(fields, { voiceNote, attachments });
    const response = await apiFetch(apiUrls.problemReports(baseURL, tenantId), {
      method: "POST",
      signal: AbortSignal.timeout(request.timeoutMs),
      headers: { ...request.headers, Authorization: `Bearer ${credential}` },
      body: request.body,
    });
    if (!response.ok) {
      throw new Error("Your report could not be sent. Try again.");
    }
    telemetry?.problemReported();
  };
}

/**
 * A report with only text stays the JSON body the API has always taken. A voice note or images turn it into
 * multipart: the same fields as JSON in a `report` part, then `voice_note` and one `attachment` part per image,
 * so the server can stream the files straight on to the report channel without holding them.
 */
export function problemReportRequest(fields: { readonly description: string; readonly diagnostics?: string }, media: { readonly voiceNote?: File; readonly attachments?: readonly File[] }): { readonly body: string | FormData; readonly headers: Record<string, string>; readonly timeoutMs: number } {
  if (!media.voiceNote && !media.attachments?.length) return { body: JSON.stringify(fields), headers: { "Content-Type": "application/json" }, timeoutMs: 12_000 };
  const form = new FormData();
  form.append("report", new Blob([JSON.stringify(fields)], { type: "application/json" }));
  if (media.voiceNote) form.append("voice_note", media.voiceNote, media.voiceNote.name);
  for (const file of media.attachments ?? []) form.append("attachment", file, file.name);
  // The browser sets the multipart boundary itself, and uploads on a classroom connection need longer than text.
  return { body: form, headers: {}, timeoutMs: 45_000 };
}
