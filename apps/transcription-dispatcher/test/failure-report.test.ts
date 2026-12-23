import { describe, expect, it } from "vitest";
import { RecorderControlApiClient } from "../src/control-api.js";
import { reportAssignmentFailure } from "../src/transcriber.js";
import { AssignmentError, ControlApiError, ProviderError } from "../src/errors.js";
import { classifyProviderStatus, openRouterReason, retryAfterMs } from "../src/provider-failure.js";
import type { DispatcherLogger, RelayInput, RetryInput } from "../src/types.js";

const lease = { jobId: "job-1", attempt: 1, leaseToken: "lease-token" };
const journey = { journeyId: "journey-1" };

async function report(error: unknown) {
  const retries: RetryInput[] = [];
  const logs: Array<{ event: string; fields?: Record<string, string | number | boolean> }> = [];
  const control = { retry: async (input: RetryInput) => void retries.push(input) };
  const logger: DispatcherLogger = { info: () => undefined, warn: (event, fields) => void logs.push({ event, fields }) };
  await reportAssignmentFailure(error, lease, journey, control, logger);
  return { retries, logs: logs.filter(({ event }) => event === "dispatcher_assignment_failed") };
}

describe("reporting a failed assignment", () => {
  it("logs the code, the provider status and the reason of a terminal failure, and reports it to the control plane", async () => {
    const { retries, logs } = await report(new ProviderError("OpenRouter request failed", "nonretryable", { status: 402 }));
    expect(retries).toMatchObject([{ jobId: "job-1", attempt: 1, errorCode: "provider_payment_required", terminal: true }]);
    expect(logs).toEqual([{ event: "dispatcher_assignment_failed", fields: { jobId: "job-1", journeyId: "journey-1", errorCode: "provider_payment_required", kind: "nonretryable", terminal: true, attempt: 1, providerStatus: 402, reason: "OpenRouter request failed" } }]);
  });

  it("logs a retryable failure as not terminal", async () => {
    const { logs } = await report(new AssignmentError("chunk download failed", true));
    expect(logs[0]?.fields).toMatchObject({ errorCode: "chunk_download_retryable", terminal: false, reason: "chunk download failed" });
  });

  it("names a fixed-message error by its message and any other error only by its class", async () => {
    expect((await report(new AssignmentError("audio duration bound exceeded"))).logs[0]?.fields).toMatchObject({ errorCode: "assignment_invalid", terminal: true, reason: "audio duration bound exceeded" });
    expect((await report(new Error("PUT https://bucket.example/chunk?signature=secret failed"))).logs[0]?.fields).toMatchObject({ errorCode: "dispatcher_failure", terminal: true, reason: "Error" });
    expect((await report(new SyntaxError("Unexpected token in https://bucket.example/chunk?signature=secret"))).logs[0]?.fields).toMatchObject({ reason: "SyntaxError" });
  });

  it("retries an OpenRouter 402 after a wait, and still ends other 4xx failures", async () => {
    expect(classifyProviderStatus(402, "openrouter")).toBe("retryable");
    expect(classifyProviderStatus(402, "deepinfra")).toBe("nonretryable");
    expect(classifyProviderStatus(401, "openrouter")).toBe("nonretryable");
    const before = Date.now();
    const { retries, logs } = await report(new ProviderError("OpenRouter request failed", classifyProviderStatus(402, "openrouter"), { status: 402 }));
    expect(retries).toMatchObject([{ attempt: 1, errorCode: "provider_payment_required", terminal: false }]);
    expect(Date.parse(retries[0]?.retryAt ?? "")).toBeGreaterThanOrEqual(before + 20_000);
    expect(logs[0]?.fields).toMatchObject({ providerStatus: 402, kind: "retryable", terminal: false });
    const named = await report(new ProviderError("OpenRouter request failed", "retryable", { status: 402, providerCode: "in_flight_budget_exhausted" }));
    expect(named.logs[0]?.fields).toMatchObject({ providerReason: "in_flight_budget_exhausted" });
    const numeric = await report(new ProviderError("Cloudflare request failed", "retryable", { status: 408, providerCode: "3007" }));
    expect(numeric.logs[0]?.fields).toMatchObject({ providerReason: "3007" });
    const echoed = await report(new ProviderError("DeepInfra request failed", "nonretryable", { status: 400, providerCode: "Bearer sk-secret echoed" }));
    expect(echoed.logs[0]?.fields).not.toHaveProperty("providerReason");
    const unauthorized = (await report(new ProviderError("OpenRouter request failed", "nonretryable", { status: 401 }))).retries[0];
    expect(unauthorized).toMatchObject({ errorCode: "provider_rejected" });
    expect(unauthorized?.retryAt).toBeUndefined();
  });

  it("asks the control plane to wait as long as the provider asked", async () => {
    const before = Date.now();
    const { retries } = await report(new ProviderError("OpenRouter request failed", "retryable", { status: 429, retryAfterMs: 600_000 }));
    expect(Date.parse(retries[0]?.retryAt ?? "")).toBeGreaterThanOrEqual(before + 600_000);
    const unnamed = await report(new ProviderError("OpenRouter request failed", "retryable", { status: 429 }));
    expect(unnamed.retries[0]?.retryAt).toBeUndefined();
  });

  it("reads a Retry-After of seconds or of a date, and never waits longer than an hour", () => {
    const now = Date.parse("2026-12-21T17:00:00Z");
    const wait = (header?: string) => retryAfterMs(new Response(null, { status: 429, headers: header === undefined ? {} : { "retry-after": header } }), now);
    expect(wait("30")).toBe(30_000);
    expect(wait("Mon, 21 Dec 2026 17:05:00 GMT")).toBe(300_000);
    expect(wait("Tue, 22 Dec 2026 00:00:00 GMT")).toBe(3_600_000);
    for (const unusable of [undefined, "0", "soon", "Mon, 21 Dec 2026 16:00:00 GMT"]) expect(wait(unusable)).toBeUndefined();
  });

  it("keeps only the short reason word from an OpenRouter error body", async () => {
    const body = (reason: unknown) => new Response(JSON.stringify({ error: { message: "free text with sk-or-v1-secret", code: 402, metadata: { reason } } }), { status: 402 });
    expect(await openRouterReason(body("in_flight_budget_exhausted"))).toBe("in_flight_budget_exhausted");
    expect(await openRouterReason(body("Contains Spaces and sk-or-v1-secret"))).toBeUndefined();
    expect(await openRouterReason(new Response("not json", { status: 402 }))).toBeUndefined();
    expect(await openRouterReason(new Response(JSON.stringify({ error: { message: "x" } }), { status: 402 }))).toBeUndefined();
  });

  // OpenRouter's 402 for a spent key limit names no reason, only error.metadata.limit_source. On 16 Dec 2026 that refusal stopped every transcript for hours while the log said only "OpenRouter request failed".
  it("names a spent key limit by its limit source when OpenRouter gives no reason", async () => {
    const refusal = (metadata: Record<string, unknown>) => new Response(JSON.stringify({ error: { message: "Key limit exceeded. $20 of $20 used", code: 402, metadata } }), { status: 402 });
    expect(await openRouterReason(refusal({ limit_source: "openrouter_key_limit", scope: "key_limit", limit_usd: 20 }))).toBe("openrouter_key_limit");
    expect(await openRouterReason(refusal({ reason: "in_flight_budget_exhausted", limit_source: "openrouter_in_flight_budget" }))).toBe("in_flight_budget_exhausted");
    expect(await openRouterReason(refusal({ limit_source: "Free text sk-or-v1-secret" }))).toBeUndefined();
  });
});

describe("relaying a failure to the log store", () => {
  async function relayed(error: unknown, relay: (input: RelayInput) => Promise<void>) {
    const sent: RelayInput[] = [];
    const warnings: string[] = [];
    const control = {
      retry: async () => undefined,
      relay: async (input: RelayInput) => {
        sent.push({ jobId: input.jobId, event: input.event, fields: input.fields });
        await relay(input);
      },
    };
    const logger: DispatcherLogger = { info: () => undefined, warn: (event) => void warnings.push(event) };
    await reportAssignmentFailure(error, lease, journey, control, logger);
    return { sent, warnings };
  }

  it("sends the failure and the schema fault to the API under the allowlisted names, after the report", async () => {
    const error = new ProviderError("DeepInfra response failed validation", "schema", { status: 200 });
    error.schemaFailure = { fieldPath: "$.segments[0].start", expectedType: "number", actualType: "string", responseSizeBytes: 120, providerRequestId: "req_1", startSeconds: 1 };
    const { sent, warnings } = await relayed(error, async () => undefined);
    expect(sent).toEqual([
      { jobId: "job-1", event: "provider_schema_invalid", fields: { field_path: "$.segments[0].start", expected_type: "number", actual_type: "string", response_size_bytes: 120, provider_request_id: "req_1" } },
      { jobId: "job-1", event: "dispatcher_assignment_failed", fields: { error_code: "provider_schema_invalid", kind: "schema", terminal: true, attempt: 1, provider_status: 200, reason: "DeepInfra response failed validation" } },
    ]);
    expect(warnings).not.toContain("dispatcher_event_relay_failed");
  });

  it("posts the event to the API's relay route with the allowlisted fields and the caller's deadline", async () => {
    const calls: Array<{ url: string; body: unknown; signal: AbortSignal | null | undefined }> = [];
    const client = new RecorderControlApiClient({
      baseUrl: "https://control.example.test",
      signer: () => ({}),
      fetch: async (input, init) => {
        calls.push({ url: String(input), body: JSON.parse(String(init?.body)), signal: init?.signal });
        return new Response(null, { status: 204 });
      },
    });
    const signal = AbortSignal.timeout(2000);
    await client.relay({ jobId: "job-1", event: "finalize_failed", fields: { error_code: "provider_timeout", attempt: 2 }, context: journey, signal });
    expect(calls).toEqual([{ url: "https://control.example.test/internal/v1/transcription/jobs/events", body: { event: "finalize_failed", job_id: "job-1", fields: { error_code: "provider_timeout", attempt: 2 } }, signal }]);
  });

  it("gives up on an API that never answers instead of holding the invocation", async () => {
    const failure = new AssignmentError("speaker turn manifest is invalid");
    const hung = (input: RelayInput & { signal?: AbortSignal }) => new Promise<void>((_, reject) => input.signal?.addEventListener("abort", () => reject(input.signal?.reason)));
    const started = Date.now();
    const { warnings } = await relayed(failure, hung);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(warnings).toContain("dispatcher_event_relay_failed");
  }, 10_000);

  it("stays quiet when the API predates the route and warns once for any other refusal", async () => {
    const failure = new AssignmentError("speaker turn manifest is invalid");
    expect((await relayed(failure, async () => Promise.reject(new ControlApiError("control API request failed", 404, false, undefined)))).warnings).not.toContain("dispatcher_event_relay_failed");
    expect((await relayed(failure, async () => Promise.reject(new ControlApiError("control API request failed", 500, true, undefined)))).warnings).toContain("dispatcher_event_relay_failed");
  });
});
