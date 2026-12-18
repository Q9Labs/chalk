import { credentialLifetimeMs } from "../credential-lifetime";
import type { TelemetryCredential, TelemetryPlatform } from "./types";

/**
 * A credential the outbox holds, and when it lapses on the platform's monotonic clock. A credential's `expiresAt` is the
 * server's time, and a device clock minutes off it would drop a good credential or send under a dead one.
 */
export type CredentialLease = { readonly credential: TelemetryCredential; readonly lapsesAt: number };

type Clocks = Pick<TelemetryPlatform, "now" | "wall">;

const wallNow = (clocks: Clocks): number => clocks.wall?.() ?? Date.now();

/**
 * The lease of the credential the source names now, or null when it names none or a lapsed one. A credential is counted from
 * when it is first seen. One that does not say how long it lives is read against the device clock.
 */
export function currentLease(credential: TelemetryCredential | null | undefined, held: CredentialLease | null, clocks: Clocks): CredentialLease | null {
  if (!credential) return null;
  const known = held?.credential.token === credential.token && held.credential.expiresAt === credential.expiresAt;
  const lease = known ? held : { credential, lapsesAt: clocks.now() + (credentialLifetimeMs(credential.token) ?? credential.expiresAt - wallNow(clocks)) };
  return isLeased(lease, clocks) ? lease : null;
}

export const isLeased = (lease: CredentialLease, clocks: Clocks): boolean => lease.lapsesAt > clocks.now();

/** A reload restarts the monotonic clock, so the journal keeps the end on the device's own clock, which the next page reads it back on. */
export function savedCredential(lease: CredentialLease, clocks: Clocks): TelemetryCredential {
  return { ...lease.credential, expiresAt: wallNow(clocks) + lease.lapsesAt - clocks.now() };
}

export function restoredLease(saved: TelemetryCredential, clocks: Clocks): CredentialLease {
  return { credential: saved, lapsesAt: clocks.now() + saved.expiresAt - wallNow(clocks) };
}
