import { expect, it } from "vitest";
import { pastAction } from "./contracts";

const playback = {
  action: "playback-event",
  spaceId: "22222222-2222-4222-8222-222222222222",
  episodeId: "33333333-3333-4333-8333-333333333333",
  recordingId: "44444444-4444-4444-8444-444444444444",
  name: "playback.progressed",
} as const;

it("accepts only the opaque UUID player id the player generates", () => {
  expect(pastAction.safeParse({ ...playback, playerId: "55555555-5555-4555-8555-555555555555" }).success).toBe(true);
  expect(pastAction.safeParse({ ...playback, playerId: "viewer@example.com" }).success).toBe(false);
});
