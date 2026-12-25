import assert from "node:assert/strict";
import test from "node:test";
import { holdBounds, judgeCall, judgeRecording, longestGaps, longestSyncGap, sampleUntilTail } from "./deploy-hold-criteria.mjs";

const sample = (status, bytesByPeer) => ({ reachable: true, status, errorCode: null, remotes: Object.entries(bytesByPeer).map(([participantId, bytes]) => ({ participantId, source: "microphone", bytes })) });
const steady = (t, bytes) => ({ t, guests: [sample("live", { b: bytes, c: bytes }), sample("live", { a: bytes, c: bytes }), sample("live", { a: bytes, b: bytes })] });

test("the longest gap is the longest time a remote microphone's bytes did not grow", () => {
  const ticks = [steady(0, 100), steady(500, 200), steady(1000, 200), steady(1500, 200), steady(2000, 300), steady(2500, 400)];
  assert.equal(longestGaps(ticks, 0).ms, 1500);
});

test("a track that never resumes counts to the last sample", () => {
  const ticks = [steady(0, 100), steady(500, 200), steady(1000, 200), steady(1500, 200)];
  assert.equal(longestGaps(ticks, 1).ms, 1000);
});

test("a call survives when every guest stays live and hears the others to the end", () => {
  const ticks = Array.from({ length: 20 }, (_, i) => steady(i * 500, 100 * (i + 1)));
  assert.deepEqual(judgeCall(ticks, 3), []);
});

test("a guest still reconnecting at the end fails the call", () => {
  const ticks = Array.from({ length: 20 }, (_, i) => steady(i * 500, 100 * (i + 1)));
  ticks.at(-1).guests[1] = sample("reconnecting", { a: 2000, c: 2000 });
  assert.match(judgeCall(ticks, 3).join(";"), /guest 2 was reconnecting at the end/);
});

test("a guest that stops receiving another guest's audio fails the call", () => {
  const frozen = Array.from({ length: 20 }, (_, i) => {
    const tick = steady(i * 500, i * 100);
    tick.guests[0] = sample("live", { b: Math.min(i * 100, 400), c: i * 100 });
    return tick;
  });
  assert.match(judgeCall(frozen, 3).join(";"), /guest 1 receives no audio from one of the other guests/);
});

// A deploy restarts Sync, so a short reconnect is expected; the call fails only when Sync stays away past the bound.
test("a guest that reconnects to Sync within the bound keeps the call", () => {
  const ticks = Array.from({ length: 40 }, (_, i) => steady(i * 500, 100 * (i + 1)));
  for (let i = 5; i < 15; i++) ticks[i].guests[2] = sample("reconnecting", { a: 100 * (i + 1), b: 100 * (i + 1) });
  assert.deepEqual(judgeCall(ticks, 3), []);
  assert.equal(longestSyncGap(ticks, 2).ms, 5000);
});

test("a guest away from Sync for longer than the bound fails the call", () => {
  const ticks = Array.from({ length: 60 }, (_, i) => steady(i * 500, 100 * (i + 1)));
  for (let i = 5; i < 27; i++) ticks[i].guests[2].syncHealth = "recovering";
  assert.ok(longestSyncGap(ticks, 2).ms > holdBounds.syncGapMs);
  assert.match(judgeCall(ticks, 3).join(";"), /guest 3 lost Sync for 11000 ms \(\+3s to \+14s\)/);
});

test("a guest whose call failed fails it even after a rejoin", () => {
  const ticks = Array.from({ length: 20 }, (_, i) => steady(i * 500, 100 * (i + 1)));
  ticks[5].guests[2] = sample("failed", { a: 600, b: 600 });
  assert.match(judgeCall(ticks, 3).join(";"), /guest 3 was failed at \+3s/);
});

test("audio from another guest that stops for longer than the media bound fails the call", () => {
  const ticks = Array.from({ length: 20 }, (_, i) => {
    const tick = steady(i * 500, 100 * (i + 1));
    if (i >= 4 && i < 10) tick.guests[0] = sample("live", { b: 500, c: 100 * (i + 1) });
    return tick;
  });
  assert.equal(longestGaps(ticks, 0).ms, 3000);
  assert.match(judgeCall(ticks, 3).join(";"), /guest 1 heard nothing from one guest for 3000 ms/);
});

test("an unreachable sample fails the call", () => {
  const ticks = Array.from({ length: 20 }, (_, i) => steady(i * 500, 100 * (i + 1)));
  ticks[7].guests[0] = { reachable: false, status: "unreachable", errorCode: null, remotes: [] };
  assert.match(judgeCall(ticks, 3).join(";"), /guest 1 was unreachable/);
});

test("a counter that restarts on a new peer connection counts as audio once it grows", () => {
  const ticks = Array.from({ length: 20 }, (_, i) => steady(i * 500, i < 10 ? 100000 + i * 100 : (i - 9) * 100));
  assert.deepEqual(judgeCall(ticks, 3), []);
  assert.equal(longestGaps(ticks, 0).ms, 500);
});

test("a counter that restarts and then stays still still fails the call", () => {
  const ticks = Array.from({ length: 20 }, (_, i) => steady(i * 500, i < 5 ? 100000 + i * 100 : 100));
  assert.match(judgeCall(ticks, 3).join(";"), /receives no audio/);
});

const recordingTicks = (statuses, id = "rec") => statuses.map((status, i) => ({ t: i * 500, guests: [{ ...sample("live", {}), recording: status ? { id, status } : null }] }));

test("a Recording that keeps recording through the hold survives", () => {
  assert.deepEqual(judgeRecording(recordingTicks(["recording", "recording", "recording"]), "rec"), []);
});

test("a Recording that fails during the hold fails even when a new one starts", () => {
  const ticks = recordingTicks(["recording", "failed", "recording"]);
  assert.match(judgeRecording(ticks, "rec").join(";"), /the Recording was failed at \+1s/);
  ticks[2].guests[0].recording.id = "other";
  assert.match(judgeRecording(ticks, "rec").join(";"), /a different Recording/);
});

test("a Recording the guest never saw fails", () => {
  assert.deepEqual(judgeRecording(recordingTicks([null, null]), "rec"), ["the recording guest never saw the Recording"]);
});

test("a Recording that disappears after the deploy and never returns fails", () => {
  assert.deepEqual(judgeRecording(recordingTicks(["recording", null, null]), "rec"), ["the recording guest saw no Recording at the end"]);
  assert.deepEqual(judgeRecording(recordingTicks(["recording", null, "recording"]), "rec"), []);
});

test("an expected microphone that first arrives late counts its gap from the first sample", () => {
  const ticks = Array.from({ length: 20 }, (_, i) => {
    const tick = steady(i * 500, 100 * (i + 1));
    if (i < 8) tick.guests[0].remotes = tick.guests[0].remotes.filter((remote) => remote.participantId !== "b");
    return tick;
  });
  assert.equal(longestGaps(ticks, 0).ms, 500);
  assert.equal(longestGaps(ticks, 0, ["b", "c"]).ms, 4000);
  assert.match(
    judgeCall(ticks, 3, [
      ["b", "c"],
      ["a", "c"],
      ["a", "b"],
    ]).join(";"),
    /guest 1 heard nothing from one guest for 4000 ms/,
  );
});

test("the sample that reaches the end of the tail is taken and judged", async () => {
  let clock = 0;
  const ticks = [];
  await sampleUntilTail({
    now: () => clock,
    wait: async (ms) => {
      clock += ms;
    },
    tailMs: 2000,
    intervalMs: 500,
    sample: async (t) => {
      // The deploy ends at 1000 ms; a guest fails exactly at the end of the tail.
      ticks.push(t === 3000 ? steady(t, 0) : steady(t, 100 * (t / 500 + 1)));
      if (t === 3000) ticks.at(-1).guests[1] = sample("failed", { a: 700, c: 700 });
      return t >= 1000 ? 1000 : null;
    },
  });
  assert.equal(ticks.at(-1).t, 3000);
  assert.match(judgeCall(ticks, 3).join(";"), /guest 2 was failed at \+3s/);
});
