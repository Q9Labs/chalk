import { credentialLifetimeMs } from "../credential-lifetime";
import type { TelemetryCredential, TelemetryPlatform } from "./types";

/**
 * A credential the outbox holds, with when it lapses on the platform's monotonic clock. A credential's `expiresAt` is the
 * server's time, and a device clock minutes off it would drop a good credential or send under a dead one.
 */
export type CredentialLease = TelemetryCredential & { readonly lapsesAt: number };

type Clocks = Pick<TelemetryPlatform, "now" | "wall">;

/** How far the device clock reads ahead of the monotonic clock. */
const wallOffset = (clocks: Clocks): number => (clocks.wall?.() ?? Date.now()) - clocks.now();

/**
 * The lease of the credential the source names now, or null when it names none or a lapsed one. A credential is counted from
 * when it is first seen. One that does not say how long it lives is read against the device clock.
 */
export function currentLease(credential: TelemetryCredential | null | undefined, held: CredentialLease | null, clocks: Clocks): CredentialLease | null {
  if (!credential) return null;
  let lease = held;
  if (lease?.token !== credential.token || lease.expiresAt !== credential.expiresAt) {
    const lifetime = credentialLifetimeMs(credential.token);
    lease = lifetime ? { ...credential, lapsesAt: clocks.now() + lifetime } : restoredLease(credential, clocks);
  }
  return isLeased(lease, clocks) ? lease : null;
}

export const isLeased = (lease: CredentialLease | null | undefined, clocks: Clocks): lease is CredentialLease => !!lease && lease.lapsesAt > clocks.now();

/** A reload restarts the monotonic clock, so the journal keeps the end on the device's own clock, which the next page reads it back on. */
export const savedCredential = (lease: CredentialLease, clocks: Clocks): TelemetryCredential => ({ ...lease, expiresAt: lease.lapsesAt + wallOffset(clocks) });

export const restoredLease = (credential: TelemetryCredential, clocks: Clocks): CredentialLease => ({ ...credential, lapsesAt: credential.expiresAt - wallOffset(clocks) });
