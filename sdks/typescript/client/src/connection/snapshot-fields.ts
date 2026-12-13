import type { V1EpisodeSnapshot } from "../sync";
import { SFUError } from "../media";
import type { ParsedAccessGrant } from "../access/grant";
import type { ConnectionLifecycleFailure } from "./lifecycle-failure";
import type { ConnectionLifecycleSnapshot } from "./index";
import type { ConnectionConnectionPhase } from "./types";

/** What follows from the grant, a transport snapshot or a failure alone. */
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
export function episodeEnded(snapshot: V1EpisodeSnapshot): boolean {
  return snapshot.control?.status === "ended" || snapshot.connection.terminalReason === "episode_ended";
}
/** Whether Sync authenticated someone other than the grant names. */
export function syncSubjectMismatched(subject: ParsedAccessGrant["subject"] | null, snapshot: V1EpisodeSnapshot): boolean {
  return subject !== null && snapshot.participantId !== null && (subject.participantId !== snapshot.participantId || subject.participantGeneration !== snapshot.participantGeneration);
}
/** A rejection that an ended Episode would explain, so its status is worth reading. */
export function needsEpisodeCheck(failure: ConnectionLifecycleFailure): boolean {
  return failure.code === "invalid_access" || (failure.cause instanceof SFUError && failure.cause.options.status === 410);
}
