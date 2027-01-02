import { V1_COMMAND_CAPABILITIES, type V1Capability } from "../generated/capabilities";
import type { SyncV1ClientFrame } from "../generated/sync";

/** Why Sync refused a command: the participant's role lacks the capability it needs, or the role has it and the call's policy said no. */
export type V1CommandRefusal = { readonly capability: V1Capability; readonly deniedBy: "role" | "call_policy" };
/** What the participant's role holds, once the client knows it. */
export type HeldCapabilities = readonly V1Capability[] | undefined;

export class V1SyncError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly refusal?: V1CommandRefusal,
  ) {
    super(message);
    this.name = "V1SyncError";
  }
}
/** Sync's answer carries only the reason, because older SDKs reject a frame with an extra key. The capability comes from the contract instead. */
export function rejectedCommand(frame: SyncV1ClientFrame, { reason, outcome }: { readonly reason: string; readonly outcome: string }, held: HeldCapabilities): V1SyncError {
  const capability = reason === "capability_denied" && "name" in frame ? V1_COMMAND_CAPABILITIES[frame.name] : undefined;
  return new V1SyncError(reason, outcome, capability && held ? { capability, deniedBy: held.includes(capability) ? "call_policy" : "role" } : undefined);
}
/** The token callback failed because access was refused for good, not because it could not be reached. */
export function syncAccessRefused(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "access.invalid";
}
