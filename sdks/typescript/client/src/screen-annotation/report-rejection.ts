import type { ConnectionLifecycleCapability } from "../connection";
import type { ScreenAnnotationCommand, ScreenAnnotationResult } from "./index";

/** Where a session says that a command was not applied. */
export type AnnotationReporter = Pick<ConnectionLifecycleCapability, "recordTransportDiagnostic">;

type Refused = Exclude<ScreenAnnotationResult, { readonly kind: "accepted" }>;
type RejectReason = Extract<Refused, { readonly kind: "rejected" }>["reason"] | Exclude<Refused["kind"], "rejected"> | "error";

/** Runs one annotation command and reports it when it was not accepted: why, which command and on which surface, never what was drawn. */
export async function reportRejection(reporter: AnnotationReporter, surface: "screen" | "document", command: ScreenAnnotationCommand, dispatch: () => Promise<ScreenAnnotationResult> | undefined): Promise<ScreenAnnotationResult> {
  const report = (reason: RejectReason) => reporter.recordTransportDiagnostic({ event: "annotation_rejected", reject_reason: reason, command_kind: command.kind, surface });
  try {
    const result = (await dispatch()) ?? ({ kind: "unavailable" } as const);
    if (result.kind !== "accepted") report(result.kind === "rejected" ? result.reason : result.kind);
    return result;
  } catch (cause) {
    report("error");
    throw cause;
  }
}
