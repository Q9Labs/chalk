import { describe, expect, it } from "vitest";
import type { RecordingDTO } from "./contracts";
import { recordingBadge } from "./lists";
import { VIDEO, videoState } from "./recording";

const failed = (failureCode: string): RecordingDTO => ({
  id: "recording",
  status: "failed",
  sourceStatus: "failed",
  sourceExpiresAt: null,
  exportStatus: "unavailable",
  exportRetryable: false,
  failureCode,
  failureMessage: null,
  transcriptionStatus: "failed",
  transcriptionExpiresAt: null,
  createdAt: "2026-12-22T10:00:00Z",
});

describe("a recording without a video", () => {
  it("does not read as a failure when nobody had anything on to record", () => {
    const state = videoState(failed("nothing_to_record"));
    expect(VIDEO[state].title).toBe("Nothing was recorded");
    expect(recordingBadge(state)).toEqual({ label: "Nothing recorded", tone: "mu" });
  });

  it("says the call ended first when its recording never got to start", () => {
    const state = videoState(failed("no_recorder_free"));
    expect(VIDEO[state].title).toBe("The call ended before recording could start");
    expect(recordingBadge(state)).toEqual({ label: "Ended before recording", tone: "mu" });
  });

  it("reads as a failure when something was on and it was lost", () => {
    const state = videoState(failed("capture_empty"));
    expect(VIDEO[state].title).toBe("The recording couldn’t be made");
    expect(recordingBadge(state)).toMatchObject({ label: "Failed", tone: "bad" });
  });
});
