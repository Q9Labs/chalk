import assert from "node:assert/strict";
import { test } from "node:test";
import { toneHz } from "./audio-decode.mjs";
import { recordingSoundFailures, toneGaps } from "./deploy-hold-recording.mjs";

const rate = 8_000;

// Two guests' tones for `seconds`, turned down as a mix may do; `quiet(guest, t)` says when a guest's tone is missing.
function recording(seconds, quiet = () => false) {
  return Float32Array.from({ length: seconds * rate }, (_, index) => {
    const t = index / rate;
    return [0, 1].reduce((sum, guest) => sum + (quiet(guest, t) ? 0 : 0.03 * Math.sin(2 * Math.PI * toneHz(guest) * t)), 0);
  });
}

test("a Recording with every guest's sound from end to end passes", () => {
  assert.deepEqual(recordingSoundFailures(recording(20), 2, 18), []);
});

test("a hole in one guest's sound is found although the other guest is heard", () => {
  const holed = recording(20, (guest, t) => guest === 1 && t >= 8 && t < 9.5);
  assert.deepEqual(toneGaps(holed, 2), [
    { guest: 1, longestMs: 0, atSeconds: 0 },
    { guest: 2, longestMs: 1_500, atSeconds: 8 },
  ]);
  assert.deepEqual(recordingSoundFailures(holed, 2, 18), ["the Recording misses guest 2 for 1500 ms from second 8"]);
});

test("a hole under a second passes, and so does a guest who comes a little after the start", () => {
  assert.deepEqual(
    recordingSoundFailures(
      recording(20, (guest, t) => (t >= 8 && t < 8.9) || (guest === 1 && t < 2)),
      2,
      18,
    ),
    [],
  );
});

test("a Recording that ends before the call did is too short", () => {
  assert.deepEqual(recordingSoundFailures(recording(12), 2, 18), ["the Recording is 12 s long, shorter than the 18 s it was held"]);
});
