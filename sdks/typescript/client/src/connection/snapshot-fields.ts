import type { V1EpisodeSnapshot } from "../sync";
import type { ParsedAccessGrant } from "../access/grant";
import type { ConnectionLifecycleSnapshot } from "./index";
import type { ConnectionConnectionPhase } from "./types";

/** The parts of the public lifecycle snapshot that follow from the grant and the transports alone. */
type EpisodeControl = NonNullable<V1EpisodeSnapshot["control"]>;

export function subjectFor(access: ParsedAccessGrant | null): ConnectionLifecycleSnapshot["subject"] {
  if (!access) return null;
  return Object.freeze({ ...access.subject });
}
export function episodeFor(access: ParsedAccessGrant | null, control: EpisodeControl | null | undefined): ConnectionLifecycleSnapshot["episode"] {
  if (!access) return null;
  return Object.freeze({
    id: access.subject.episodeId,
    startedAt: access.episodeStartedAt ?? null,
    deadline: control ? new Date(control.deadlineAtMs).toISOString() : null,
  });
}
const TRANSPORT_PHASES = new Map<string | undefined, ConnectionConnectionPhase>([
  ["live", "healthy"],
  ["recovering", "recovering"],
  ["terminal", "failed"],
  ["failed", "failed"],
  ["stopped", "stopped"],
  ["connecting", "connecting"],
]);
export function transportPhase(phase: string | undefined): ConnectionConnectionPhase {
  return TRANSPORT_PHASES.get(phase) ?? "idle";
}
