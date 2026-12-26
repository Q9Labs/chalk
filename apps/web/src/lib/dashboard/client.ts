import { requestSession, takeEarlySession } from "../session-request";
import { clearSignedInHint } from "../signed-in-hint";
import type { ActionResults, DashboardPage, DashboardPages, SessionDTO } from "./contracts";
import { DASHBOARD_RETURN_PATH } from "./return-path";

// The browser half of the dashboard. It holds only the session-bound CSRF token, never a secret:
// the sealed session and every engine credential stay in HttpOnly cookies and the Pages Functions.

export type Provider = "google" | "apple";

/** A failed dashboard request, with the server's error code. */
export class DashboardRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(code);
    this.name = "DashboardRequestError";
  }
}

/** The sign-in redirect for a provider. `returnTo` must be a dashboard path, as `/auth/start` accepts. */
export function signInURL(provider: Provider, returnTo = "/dashboard"): string {
  const query = new URLSearchParams({ provider, returnTo: DASHBOARD_RETURN_PATH.test(returnTo) ? returnTo : "/dashboard" });
  return `/auth/start?${query}`;
}

let csrfToken: string | undefined;

/** The signed-in person, or a `sign_in_required` error. Expired sessions require a new sign-in. */
export async function loadSession(): Promise<SessionDTO> {
  const response = await (takeEarlySession() ?? requestSession());
  const body: unknown = await readJSON(response);
  if (response.ok && isSession(body)) {
    csrfToken = body.csrfToken;
    return body;
  }
  if (response.status === 401) clearSignedInHint();
  throw toError(response, body);
}

export async function signOut(): Promise<void> {
  const response = await post("/auth/sign-out", {});
  if (!response.ok) throw toError(response, await readJSON(response));
  csrfToken = undefined;
}

export async function clearOwnerSeats(): Promise<void> {
  const response = await post("/auth/clear-owner-seats", {});
  if (!response.ok) throw toError(response, await readJSON(response));
}

export async function readPage<P extends DashboardPage>(page: P, query: DashboardPages[P]["query"]): Promise<DashboardPages[P]["data"]> {
  return (await readPageTimed(page, query)).data;
}

/** A page read with the server's clock offset: its `Date` header minus this page's clock, or null without one. */
export async function readPageTimed<P extends DashboardPage>(page: P, query: DashboardPages[P]["query"]): Promise<{ data: DashboardPages[P]["data"]; offset: number | null }> {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (typeof value === "string") search.set(key, value);
  const suffix = search.size ? `?${search}` : "";
  const response = await fetch(`/dashboard-api/${page}${suffix}`, { headers: { Accept: "application/json" }, cache: "no-store" });
  const served = Date.parse(response.headers.get("Date") ?? "");
  const offset = Number.isFinite(served) ? served - Date.now() : null;
  return { data: await send(async () => response), offset };
}

export async function act<P extends DashboardPage, A extends DashboardPages[P]["action"]>(page: P, action: A): Promise<ActionResults[A["action"]]> {
  return send(() => dashboardPost(`/dashboard-api/${page}`, action));
}

async function send<T>(request: () => Promise<Response>): Promise<T> {
  const response = await request();
  if (!response.ok) throw toError(response, await readJSON(response));
  // The server's handlers build these shapes from the contract types, on this same origin.
  return response.json();
}

export async function dashboardPost(path: string, body: object, signal?: AbortSignal): Promise<Response> {
  if (!csrfToken) await loadSession();
  return post(path, body, signal);
}

function post(path: string, body: object, signal?: AbortSignal): Promise<Response> {
  return fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", "X-CSRF-Token": csrfToken ?? "" },
    body: JSON.stringify(body),
    cache: "no-store",
    signal,
  });
}

async function readJSON(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function bodyRetryAfter(body: unknown): number | undefined {
  if (!body || typeof body !== "object" || !("error" in body)) return undefined;
  const { error } = body;
  if (!error || typeof error !== "object" || !("retryAfterSeconds" in error)) return undefined;
  const seconds = error.retryAfterSeconds;
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

/** Seconds from a `Retry-After` header, which is either a number of seconds or an HTTP date. */
function headerRetryAfter(header: string | null): number | undefined {
  if (header === null) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, (date - Date.now()) / 1000) : undefined;
}

function toError(response: Response, body: unknown): DashboardRequestError {
  const code = errorCode(body) ?? (response.status >= 500 ? "service_unavailable" : "request_failed");
  return new DashboardRequestError(response.status, code, headerRetryAfter(response.headers.get("Retry-After")) ?? bodyRetryAfter(body));
}

function errorCode(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || !("error" in body)) return undefined;
  const { error } = body;
  return error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

function isSession(body: unknown): body is SessionDTO {
  return Boolean(body && typeof body === "object" && "csrfToken" in body && typeof body.csrfToken === "string" && "profile" in body && body.profile && typeof body.profile === "object");
}

/**
 * How a failed read ends, sorted once for every page: a lost session signs in again and stops all reads, any other
 * client error is final for what was read, and server, network and rate-limit failures are retried with backoff.
 */
export function failureKind(error: unknown): "sign-in" | "terminal" | "transient" {
  if (needsSignIn(error)) return "sign-in";
  if (error instanceof DashboardRequestError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) return "terminal";
  return "transient";
}

/** Whether the person has to sign in again before anything else works. */
export function needsSignIn(error: unknown): boolean {
  return error instanceof DashboardRequestError && error.status === 401 && ["sign_in_required", "session_binding_mismatch"].includes(error.code);
}

/** Plain words for a failed request, with the wait when the engine is rate limiting. */
export function errorMessage(error: unknown): string {
  if (!(error instanceof DashboardRequestError)) return "Check your connection, then try again.";
  if (error.code === "engine_rate_limited" || error.status === 429) {
    const seconds = error.retryAfterSeconds ?? 60;
    return `Chalk is getting a lot of requests. Try again in ${seconds < 90 ? `${seconds} seconds` : `${Math.round(seconds / 60)} minutes`}.`;
  }
  if (error.code === "fresh_sign_in_required") return "Sign in again to make this change. It keeps your account safe.";
  if (error.code === "identity_temporarily_unavailable") return "Sign-in is briefly unavailable. Try again in a moment.";
  if (error.code === "admission_pending") return "The call is still letting you in. Try again in a moment.";
  if (error.code === "api_key_invalid_expiry") return "API key expiry must be in the future and no more than 365 days from now.";
  if (error.code === "invalid_cursor") return "Your calls had changed, so Home loaded them again.";
  if (error.code === "invalid_request") return "Check the values you entered, then try again.";
  if (error.status === 404) return "This isn’t here anymore. It may have been archived.";
  if (error.status >= 500) return "Chalk couldn’t finish that. Try again in a moment.";
  return "That didn’t work. Check your connection, then try again.";
}

/** A new idempotency key for one user intent; reuse it when retrying that same intent. */
export function intentKey(): string {
  return crypto.randomUUID();
}
