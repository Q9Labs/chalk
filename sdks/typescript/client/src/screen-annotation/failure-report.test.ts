import { describe, expect, it } from "vitest";
import type { TransportDiagnostic } from "../transport-diagnostics";
import { ANNOTATION_FAILURE_REPEAT_MS, annotationFailureReporter } from "./failure-report";
import type { ScreenAnnotationCommand } from "./index";

const commit = { kind: "commit" } as ScreenAnnotationCommand;
const undo = { kind: "undo" } as ScreenAnnotationCommand;

function reporter(surface: "screen" | "document" = "document") {
  const rows: TransportDiagnostic[] = [];
  let at = 0;
  const connection = { getSnapshot: () => ({ state: "live" }), recordTransportDiagnostic: (row: TransportDiagnostic) => rows.push(row) } as never;
  const report = annotationFailureReporter(connection, surface, () => at);
  return { rows, report, advance: (ms: number) => void (at += ms) };
}
const sync = (phase: string) => ({ getSnapshot: () => ({ connection: { phase } }) }) as never;

describe("annotationFailureReporter", () => {
  it("records why a mark did not apply, with the call state and Sync phase, and nothing of the mark", () => {
    const { rows, report } = reporter();
    report(commit, { kind: "rejected", reason: "capacity" }, sync("live"));
    expect(rows).toEqual([{ event: "annotation_failed", annotation_surface: "document", annotation_command: "commit", annotation_failure: "capacity", state: "live", phase: "live" }]);
  });

  it("names a delivery Sync never confirmed and a missing annotation connection, and calls a terminal Sync failed", () => {
    const { rows, report } = reporter("screen");
    report(commit, { kind: "delivery_unknown" }, sync("recovering"));
    report(undo, { kind: "unavailable" }, sync("terminal"));
    expect(rows.map((row) => [row.annotation_surface, row.annotation_command, row.annotation_failure, row.phase])).toEqual([
      ["screen", "commit", "delivery_unknown", "recovering"],
      ["screen", "undo", "unavailable", "failed"],
    ]);
  });

  it("records nothing for an accepted command", () => {
    const { rows, report } = reporter();
    report(commit, { kind: "accepted", layer_id: "00000000-0000-4000-8000-000000000000", revision: 3 }, sync("live"));
    expect(rows).toEqual([]);
  });

  it("reports a burst of the same refusal once per window, and a new reason straight away", () => {
    const { rows, report, advance } = reporter();
    for (let stroke = 0; stroke < 20; stroke++) {
      report(commit, { kind: "rejected", reason: "rate_limited" }, sync("live"));
      advance(100);
    }
    report(commit, { kind: "rejected", reason: "stale_fence" }, sync("live"));
    advance(ANNOTATION_FAILURE_REPEAT_MS);
    report(commit, { kind: "rejected", reason: "rate_limited" }, sync("live"));
    expect(rows.map((row) => row.annotation_failure)).toEqual(["rate_limited", "stale_fence", "rate_limited"]);
  });

  it("reports nothing when the connection has no telemetry", () => {
    const report = annotationFailureReporter({}, "document");
    expect(() => report(commit, { kind: "rejected", reason: "capacity" }, null)).not.toThrow();
  });
});
