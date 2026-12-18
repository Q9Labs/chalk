import { credentialLifetimeMs } from "@q9labsai/chalk-client/effect";

// Deadlines here are on `performance.now()`, which no wall-clock offset or step moves.

/** The deadline of an expiry stamped on this device by another program, such as Chalk Helper, which reads the same wall clock. */
export function sameDeviceDeadline(expiresAtMs: number): number {
  return performance.now() + expiresAtMs - Date.now();
}

/**
 * When Chalk Helper stops honouring a ticket the server minted. `requestedAt` is the `performance.now()` before it was asked for.
 * The Helper reads a ticket against the device clock and never grants more than its lifetime, so a fast clock ends it sooner.
 * On a clock so fast that the ticket already looks expired, the Helper refuses the ticket itself.
 */
export function ticketDeadline({ ticket, expiresAtMs }: { readonly ticket: string; readonly expiresAtMs: number }, requestedAt: number): number {
  const lifetime = credentialLifetimeMs(ticket);
  if (lifetime === null) throw new Error("The ticket does not say how long it lives.");
  const full = requestedAt + lifetime;
  const onDeviceClock = sameDeviceDeadline(expiresAtMs);
  return onDeviceClock > performance.now() ? Math.min(full, onDeviceClock) : full;
}
