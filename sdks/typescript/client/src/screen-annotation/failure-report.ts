import type { ConnectionLifecycleCapability, ConnectionPorts } from "../connection";
import type { TransportDiagnostic } from "../transport-diagnostics";
import type { ScreenAnnotationCommand, ScreenAnnotationResult } from "./index";

/** What a session needs to report: the connection may leave both out, and then nothing is reported. */
export type AnnotationFailureConnection = Partial<Pick<ConnectionLifecycleCapability, "getSnapshot" | "recordTransportDiagnostic">>;
type SyncSnapshot = Partial<Pick<ConnectionPorts["sync"], "getSnapshot">>;

/** A burst of refused marks, as on a full page or a dropped connection, reports each reason once in this window. */
export const ANNOTATION_FAILURE_REPEAT_MS = 10_000;

const monotonicNow = () => globalThis.performance?.now() ?? Date.now();

/**
 * Reports an annotation command that did not apply as an `annotation_failed` row: the surface, the command, and why: Sync's
 * refusal, a delivery Sync never confirmed (`delivery_unknown`), or no annotation connection (`unavailable`), with the call
 * state and Sync phase. It never carries the mark itself. "The mark could not be applied." can then be traced in diagnose.
 */
export function annotationFailureReporter(connection: AnnotationFailureConnection, surface: NonNullable<TransportDiagnostic["annotation_surface"]>, now: () => number = monotonicNow) {
  const reported = new Map<string, number>();
  return (command: ScreenAnnotationCommand, result: ScreenAnnotationResult, sync: SyncSnapshot | null | undefined): void => {
    if (result.kind === "accepted" || !connection.recordTransportDiagnostic) return;
    const failure = result.kind === "rejected" ? result.reason : result.kind;
    const key = `${command.kind}:${failure}`;
    const at = now();
    const last = reported.get(key);
    if (last !== undefined && at - last < ANNOTATION_FAILURE_REPEAT_MS) return;
    reported.set(key, at);
    const phase = sync?.getSnapshot?.().connection.phase;
    connection.recordTransportDiagnostic({
      event: "annotation_failed",
      annotation_surface: surface,
      annotation_command: command.kind,
      annotation_failure: failure,
      state: connection.getSnapshot?.().state,
      phase: phase === "terminal" ? "failed" : phase,
    });
  };
}
