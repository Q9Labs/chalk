import { ChalkAPIError, errorCode, requestId } from "./errors.js";
import { retryAfterHeaderMs } from "../access/capacity-wait.js";
import { MEDIA_PROVIDERS, MEDIA_PROVIDERS_HEADER } from "../urls.js";
import type { ChalkIdempotencyOptions, ChalkServerClientOptions, ChalkServerHeaders } from "./types.js";

type RetryMode = "never" | "always" | "caller_idempotency";
export type ServerRequest = {
  readonly body?: unknown;
  readonly expectedStatus: number;
  readonly headers?: ChalkServerHeaders;
  readonly idempotency?: ChalkIdempotencyOptions;
  readonly method: "DELETE" | "GET" | "PATCH" | "POST" | "PUT";
  readonly path: string;
  readonly response?: "text";
  readonly retry: RetryMode;
};

type Attempt = {
  readonly apiBaseURL: string;
  readonly apiKey: string;
  readonly fetch: typeof globalThis.fetch;
  readonly idempotencyKey: string | undefined;
  readonly input: ServerRequest;
  readonly options: ChalkServerClientOptions;
  readonly retries: number;
};

const retryableStatuses = new Set([429, 502, 503, 504]);
const maxRetries = 2;

export function createServerRequester(options: ChalkServerClientOptions, apiKey: string, apiBaseURL: string, fetchImplementation: typeof globalThis.fetch) {
  return <T>(input: ServerRequest): Promise<T> => {
    const suppliedKey = input.idempotency?.idempotencyKey;
    const attempt = {
      apiBaseURL,
      apiKey,
      fetch: fetchImplementation,
      idempotencyKey: idempotencyKey(input.retry, suppliedKey),
      input,
      options,
      retries: retryCount(input.retry, suppliedKey),
    };
    return performAttempt<T>(attempt, 0);
  };
}

async function performAttempt<T>(attempt: Attempt, index: number): Promise<T> {
  const response = await fetchAttempt(attempt, index);
  if (response.status === attempt.input.expectedStatus) return decodeSuccess<T>(response, attempt.input.response);
  if (canRetryResponse(response, attempt.retries, index)) return retryResponse<T>(response, attempt, index);
  throw await responseError(response, attempt.input.retry !== "never");
}

async function fetchAttempt(attempt: Attempt, index: number): Promise<Response> {
  try {
    return await attempt.fetch(requestURL(attempt), requestInit(attempt));
  } catch {
    return retryTransport(attempt, index);
  }
}

async function retryTransport(attempt: Attempt, index: number): Promise<Response> {
  if (index >= attempt.retries) throw new ChalkAPIError({ code: "network_error", retryable: attempt.input.retry !== "never", status: 0 });
  await retryDelay(index);
  return fetchAttempt(attempt, index + 1);
}

async function retryResponse<T>(response: Response, attempt: Attempt, index: number): Promise<T> {
  await discard(response);
  await retryDelay(index);
  return performAttempt<T>(attempt, index + 1);
}

async function decodeSuccess<T>(response: Response, mode: ServerRequest["response"]): Promise<T> {
  if (response.status === 204) return undefined as T;
  try {
    return (await (mode === "text" ? response.text() : response.json())) as T;
  } catch {
    throw new ChalkAPIError({ code: "invalid_response", requestId: requestId(response.headers), retryable: false, status: response.status });
  }
}

function canRetryResponse(response: Response, retries: number, index: number): boolean {
  if (index >= retries) return false;
  // A 503 with Retry-After, such as a call waiting for room to start, needs that wait, not an immediate retry.
  if (response.status === 503 && response.headers.has("retry-after")) return false;
  return retryableStatuses.has(response.status);
}

function requestURL(attempt: Attempt): URL {
  return new URL(attempt.input.path.replace(/^\/+/u, ""), attempt.apiBaseURL);
}

function requestInit(attempt: Attempt): RequestInit {
  return {
    method: attempt.input.method,
    headers: requestHeaders(attempt),
    ...serializedBody(attempt.input.body),
  };
}

function serializedBody(body: unknown): { readonly body?: string } {
  if (body === undefined) return {};
  return { body: JSON.stringify(body) };
}

function requestHeaders(attempt: Attempt): Headers {
  const headers = new Headers(attempt.options.headers);
  for (const [name, value] of Object.entries(attempt.input.headers ?? {})) headers.set(name, value);
  if (attempt.input.body !== undefined) headers.set("content-type", "application/json");
  if (attempt.idempotencyKey !== undefined) headers.set("idempotency-key", attempt.idempotencyKey);
  headers.set("authorization", `Bearer ${attempt.apiKey}`);
  // The API binds an Episode to the Chalk SFU only for an SDK that declares it.
  headers.set(MEDIA_PROVIDERS_HEADER, MEDIA_PROVIDERS);
  return headers;
}

async function responseError(response: Response, retryable: boolean): Promise<ChalkAPIError> {
  const code = errorCode(await errorBody(response));
  const pendingReplacement = response.status === 409 && code === "participant.media_replacement_pending";
  const retryAfter = response.headers.get("retry-after");
  return new ChalkAPIError({ code, requestId: requestId(response.headers), retryable: pendingReplacement || (retryable && retryableStatuses.has(response.status)), status: response.status, ...(retryAfter === null ? {} : { retryAfterMs: retryAfterHeaderMs(retryAfter) }) });
}

async function errorBody(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

function idempotencyKey(mode: RetryMode, suppliedKey: string | undefined): string | undefined {
  if (mode !== "caller_idempotency") return undefined;
  return suppliedKey ?? globalThis.crypto.randomUUID();
}

function retryCount(mode: RetryMode, suppliedKey: string | undefined): number {
  if (mode === "always") return maxRetries;
  if (mode === "caller_idempotency") return suppliedKey === undefined ? 0 : maxRetries;
  return 0;
}

async function discard(response: Response): Promise<void> {
  try {
    await response.arrayBuffer();
  } catch {
    // The retry decision is based on status; an unreadable error body must not widen it.
  }
}

function retryDelay(attempt: number): Promise<void> {
  const ceiling = Math.min(400, 50 * 2 ** attempt);
  return new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * (ceiling + 1))));
}
