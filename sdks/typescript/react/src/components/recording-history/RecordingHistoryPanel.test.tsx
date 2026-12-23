// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { RecordingHistoryPanel, type RecordingHistoryItem } from "./RecordingHistoryPanel";

afterEach(() => document.body.replaceChildren());

function textOf(failureCode: string, failureMessage: string): string {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const recording: RecordingHistoryItem = {
    id: "0d3f5a52-0000-4000-8000-000000000001",
    episode_id: "0d3f5a52-0000-4000-8000-000000000002",
    created_at: "2026-12-22T10:00:00Z",
    updated_at: "2026-12-22T10:30:00Z",
    status: "failed",
    source: { status: "failed" },
    export: { status: "unavailable", retryable: false, failure_code: failureCode, failure_message: failureMessage },
  };
  act(() => createRoot(container).render(<RecordingHistoryPanel recordings={[recording]} />));
  return container.textContent ?? "";
}

it("says nothing was recorded when nobody had anything on, and calls a lost capture failed", () => {
  const empty = textOf("nothing_to_record", "Nobody had a microphone, camera or screen on, so there was nothing to record.");
  expect(empty).toContain("Nothing recorded");
  expect(empty).toContain("Nobody had a microphone, camera or screen on");
  expect(empty).not.toContain("Failed");
  expect(textOf("capture_empty", "The recording capture did not complete.")).toContain("Capture failed");
});
