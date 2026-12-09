const accessGrantErrorCodes = [
  "media_token.required",
  "media_token.malformed",
  "media_token.invalid_header",
  "media_token.unknown_key",
  "media_token.invalid_signature",
  "media_token.invalid_issuer",
  "media_token.invalid_audience",
  "media_token.invalid_time_claims",
  "media_token.not_yet_valid",
  "media_token.expired",
  "media_token.lifetime_exceeded",
  "media_token.invalid_subject",
  "media_token.subject_mismatch",
  "participant.generation_mismatch",
  "participant.connection_superseded",
  "access.forbidden",
] as const;

export type ChalkAccessGrantErrorCode = (typeof accessGrantErrorCodes)[number];

export type ChalkAPIErrorCode = ChalkAccessGrantErrorCode | "network_error" | "invalid_response" | "request_failed" | (string & {});

const safeCodePattern = /^[a-z][a-z0-9_.-]{0,63}$/u;
const safeRequestIdPattern = /^[A-Za-z0-9._:-]{1,128}$/u;

export class ChalkAPIError extends Error {
  readonly code: ChalkAPIErrorCode;
  readonly requestId: string | undefined;
  readonly retryable: boolean;
  readonly status: number;
  /** How long the API asked the caller to wait before trying again, from its Retry-After header. */
  readonly retryAfterMs: number | undefined;

  constructor(input: { code: ChalkAPIErrorCode; requestId?: string; retryable: boolean; status: number; retryAfterMs?: number }) {
    super(messageFor(input.code, input.status));
    this.name = "ChalkAPIError";
    this.code = input.code;
    this.status = input.status;
    this.retryable = input.retryable;
    this.requestId = input.requestId;
    this.retryAfterMs = input.retryAfterMs;
  }
}

/** Narrows known access-grant failures while preserving their status and request ID. */
export function isChalkAccessGrantError(error: unknown): error is ChalkAPIError & { readonly code: ChalkAccessGrantErrorCode } {
  return error instanceof ChalkAPIError && accessGrantErrorCodes.some((code) => code === error.code);
}

export class ChalkServerOnlyError extends Error {
  constructor() {
    super("The Chalk server client is available only in Node.js runtimes.");
    this.name = "ChalkServerOnlyError";
  }
}

export function errorCode(value: unknown): ChalkAPIErrorCode {
  return safeErrorCode(errorCodeValue(value));
}

export function requestId(headers: Headers): string | undefined {
  return safeRequestId(headers.get("x-request-id") ?? headers.get("x-chalk-request-id"));
}

function errorCodeValue(value: unknown): unknown {
  if (!isRecord(value)) return undefined;
  if (!isRecord(value.error)) return undefined;
  return value.error.code;
}

function safeErrorCode(value: unknown): ChalkAPIErrorCode {
  if (typeof value !== "string") return "request_failed";
  if (!safeCodePattern.test(value)) return "request_failed";
  return value;
}

function safeRequestId(value: string | null): string | undefined {
  if (value === null) return undefined;
  if (!safeRequestIdPattern.test(value)) return undefined;
  return value;
}

function messageFor(code: ChalkAPIErrorCode, status: number): string {
  if (code === "network_error") return "The Chalk API could not be reached.";
  if (code === "invalid_response") return "The Chalk API returned an invalid response.";
  return status > 0 ? `The Chalk API request failed with HTTP ${status}.` : "The Chalk API request failed.";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object") return false;
  if (value === null) return false;
  return !Array.isArray(value);
}
