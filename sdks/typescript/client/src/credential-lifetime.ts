import { decodeBase64Url } from "./access/base64-url";

/**
 * How long a credential lives, from its own `iat` and `exp`, or null when it does not say. Both are the server's time, so
 * the difference holds on a device whose clock is wrong: count it on a monotonic clock from when the credential arrived.
 */
export function credentialLifetimeMs(token: string): number | null {
  let claims: { readonly iat?: unknown; readonly exp?: unknown } | null;
  try {
    claims = JSON.parse(decodeBase64Url(token.split(".")[1] ?? ""));
  } catch {
    return null;
  }
  const issuedAt = claims?.iat;
  const expiresAt = claims?.exp;
  return typeof issuedAt === "number" && typeof expiresAt === "number" && expiresAt > issuedAt ? (expiresAt - issuedAt) * 1000 : null;
}
