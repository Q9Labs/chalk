import { z } from "zod";
import type { DashboardEnvironment } from "./config";
import type { Identity } from "./identity";
import { DashboardError } from "./http";
import { SIGNED_IN_COOKIE } from "../src/lib/signed-in-hint";

type CookiePurpose = "session" | "tenant" | "call_name" | "login_google" | "login_apple" | "binding" | "seats" | `seat_${string}`;
const encoder = new TextEncoder();
function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}
function bytes(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
}
async function key(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", encoder.encode(secret)), "AES-GCM", false, ["encrypt", "decrypt"]);
}
export async function seal(value: unknown, secret: string, purpose: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(purpose) }, await key(secret), encoder.encode(JSON.stringify(value)));
  return `${base64(iv)}.${base64(new Uint8Array(ciphertext))}`;
}
export async function unseal(value: string, secret: string, purpose: string): Promise<unknown> {
  const [iv, ciphertext, extra] = value.split(".");
  if (!iv || !ciphertext || extra) throw new DashboardError(401, "invalid_cookie");
  try {
    return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(iv), additionalData: encoder.encode(purpose) }, await key(secret), bytes(ciphertext))));
  } catch {
    throw new DashboardError(401, "invalid_cookie");
  }
}
function cookieName(env: DashboardEnvironment, purpose: CookiePurpose): string {
  return `${new URL(env.DASHBOARD_ORIGIN).protocol === "https:" ? "__Host-" : "local_"}chalk_${purpose}`;
}
export function readCookie(request: Request, env: DashboardEnvironment, purpose: CookiePurpose): string | undefined {
  const prefix = `${cookieName(env, purpose)}=`;
  return request.headers
    .get("Cookie")
    ?.split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(prefix))
    ?.slice(prefix.length);
}
export function writeCookie(response: Response, env: DashboardEnvironment, purpose: CookiePurpose, value: string, maxAge = 2592000): void {
  const secure = new URL(env.DASHBOARD_ORIGIN).protocol === "https:" ? "; Secure" : "";
  response.headers.append("Set-Cookie", `${cookieName(env, purpose)}=${value}; Path=/; HttpOnly; SameSite=${purpose === "login_apple" && secure ? "None" : "Lax"}${secure}; Max-Age=${maxAge}`);
}
/** The readable twin of the session cookie: same lifetime, no value worth stealing. */
export function writeSignedInHint(response: Response, env: DashboardEnvironment, maxAge = 2592000): void {
  const secure = new URL(env.DASHBOARD_ORIGIN).protocol === "https:" ? "; Secure" : "";
  response.headers.append("Set-Cookie", `${SIGNED_IN_COOKIE}=${maxAge > 0 ? "1" : ""}; Path=/; SameSite=Lax${secure}; Max-Age=${maxAge}`);
}
const bindingSchema = z.object({ userId: z.string(), sessionId: z.string(), expiresAt: z.number() });
export type SessionBinding = z.infer<typeof bindingSchema>;
export async function binding(request: Request, env: DashboardEnvironment): Promise<SessionBinding> {
  const value = readCookie(request, env, "binding");
  if (!value) throw new DashboardError(401, "sign_in_required");
  const result = bindingSchema.parse(await unseal(value, env.SESSION_SECRET, "binding"));
  if (result.expiresAt < Date.now()) throw new DashboardError(401, "sign_in_required");
  return result;
}
export async function csrfToken(identity: Pick<Identity, "userId" | "sessionId">, env: DashboardEnvironment): Promise<string> {
  const hmac = await crypto.subtle.importKey("raw", encoder.encode(env.SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return base64(new Uint8Array(await crypto.subtle.sign("HMAC", hmac, encoder.encode(JSON.stringify(["dashboard-csrf-v1", identity.userId, identity.sessionId])))));
}
export async function checkCsrf(request: Request, identity: Pick<Identity, "userId" | "sessionId">, env: DashboardEnvironment): Promise<void> {
  const supplied = request.headers.get("X-CSRF-Token") ?? "";
  const expected = await csrfToken(identity, env);
  let difference = supplied.length ^ expected.length;
  for (let i = 0; i < expected.length; i++) difference |= expected.charCodeAt(i) ^ (supplied.charCodeAt(i) || 0);
  if (difference !== 0) throw new DashboardError(403, "csrf_rejected");
}
export async function setSession(response: Response, env: DashboardEnvironment, sealedSession: string, identity: Identity): Promise<void> {
  const maxAge = Math.max(0, Math.floor((identity.expiresAt - Date.now()) / 1000));
  writeCookie(response, env, "session", sealedSession, maxAge);
  writeSignedInHint(response, env, maxAge);
  writeCookie(response, env, "binding", await seal({ userId: identity.userId, sessionId: identity.sessionId, expiresAt: identity.expiresAt }, env.SESSION_SECRET, "binding"));
}
export function clearSeatCookies(response: Response, request: Request, env: DashboardEnvironment): void {
  writeCookie(response, env, "seats", "", 0);
  clearLegacySeatCookies(response, request, env);
}
// Owner: web. Per-Space `seat_*` cookies predate the sealed `seats` cookie (29 Oct 2026). Remove with the read in
// owner-seats.ts on 15 Jan 2027, when every session that could hold one has expired.
export function clearLegacySeatCookies(response: Response, request: Request, env: DashboardEnvironment): void {
  const prefix = cookieName(env, "seat_");
  for (const pair of request.headers.get("Cookie")?.split(";") ?? []) {
    const name = pair.trim().split("=")[0] ?? "";
    const suffix = name.slice(prefix.length);
    if (name.startsWith(prefix) && /^[a-zA-Z0-9_-]+$/.test(suffix)) writeCookie(response, env, `seat_${suffix}`, "", 0);
  }
}
export function clearSession(response: Response, env: DashboardEnvironment, request: Request): void {
  writeCookie(response, env, "session", "", 0);
  writeSignedInHint(response, env, 0);
  writeCookie(response, env, "tenant", "", 0);
  writeCookie(response, env, "binding", "", 0);
  clearSeatCookies(response, request, env);
}
