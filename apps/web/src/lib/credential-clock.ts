import { credentialLifetimeMs } from "@q9labsai/chalk-client/effect";

// Deadlines here are on `performance.now()`, which no wall-clock offset or step moves.

/** When a token the server minted lapses. `requestedAt` is the `performance.now()` before it was asked for. */
export function tokenDeadline(token: string, requestedAt: number): number {
  const lifetime = credentialLifetimeMs(token);
  if (lifetime === null) throw new Error("The credential does not say how long it lives.");
  return requestedAt + lifetime;
}

/** The deadline of an expiry stamped on this device by another program, such as Chalk Helper, which reads the same wall clock. */
export function sameDeviceDeadline(expiresAtMs: number): number {
  return performance.now() + expiresAtMs - Date.now();
}
