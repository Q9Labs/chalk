import { expect, it } from "vitest";
import { RECEIVE_STALL_WINDOW_MS, ReceiveStallDetector } from "./receive-stall-detector";

it("never calls a silent speaker's Opus DTX keep-alives a stall", () => {
  const detector = new ReceiveStallDetector();
  // A microphone nobody speaks into still sends a packet at least every 400 ms (about 5 a second with RED), and the SDK samples every second.
  for (let second = 0; second <= 60; second++) {
    const { stalled } = detector.sample(second * 1000, [{ publicationId: "microphone", trackId: "track", stallAfterMs: RECEIVE_STALL_WINDOW_MS, packets: 1_000 + Math.floor(second * 2.5) }]);
    expect(stalled).toEqual([]);
  }
});

it("calls a microphone that sends nothing for the stall window a stall", () => {
  const detector = new ReceiveStallDetector();
  for (let second = 0; second <= 3; second++) detector.sample(second * 1000, [{ publicationId: "microphone", trackId: "track", stallAfterMs: RECEIVE_STALL_WINDOW_MS, packets: 1_000 + second * 50 }]);
  const stalls = [];
  for (let second = 4; second <= 11; second++) stalls.push(...detector.sample(second * 1000, [{ publicationId: "microphone", trackId: "track", stallAfterMs: RECEIVE_STALL_WINDOW_MS, packets: 1_150 }]).stalled);
  expect(stalls).toContain("microphone");
});
