import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSpeechCursor, detectSpeech, readVoiceTracks, type VoiceTrack } from "../src/compose/speech.js";
import type { DecodedMediaIndexV1 } from "../src/decoded-media.js";

const ROOM_DB = -70;
const VOICE_DB = -20;

/** A 20-second microphone at room level, with `[startMs, endMs, decibels]` sounds on it. */
function microphone(participantId: string, ...sounds: readonly (readonly [number, number, number?])[]): VoiceTrack {
  const decibels = new Float32Array(200).fill(ROOM_DB);
  for (const [startMs, endMs, level = VOICE_DB] of sounds) decibels.fill(level, startMs / 100, endMs / 100);
  return { participantId, decibels };
}

test("the floor passes to someone who keeps talking, not to a quick yes", () => {
  const { turns } = detectSpeech([microphone("teacher", [0, 6_000]), microphone("student", [2_000, 2_800, -10], [7_000, 11_000])]);
  assert.deepEqual(turns, [
    { participantId: "teacher", startMs: 0, endMs: 6_000 },
    { participantId: "student", startMs: 7_000, endMs: 11_000 },
  ]);
});

test("a pause inside a sentence does not end the turn", () => {
  const { turns } = detectSpeech([microphone("teacher", [0, 3_000], [3_700, 6_000])]);
  assert.deepEqual(turns, [{ participantId: "teacher", startMs: 0, endMs: 6_000 }]);
});

test("a teacher's echo in a student's microphone is not a second voice", () => {
  const { speaking } = detectSpeech([microphone("teacher", [0, 5_000]), microphone("student", [0, 5_000, VOICE_DB - 16])]);
  assert.deepEqual(speaking, [{ participantId: "teacher", startMs: 0, endMs: 5_000 }]);
});

test("bursts over someone who keeps talking do not take the picture from them", () => {
  const { turns } = detectSpeech([microphone("teacher", [0, 10_000]), microphone("student", [3_000, 3_700, -10], [3_900, 4_600, -10], [4_800, 5_500, -10])]);
  assert.deepEqual(
    turns.map(({ participantId }) => participantId),
    ["teacher"],
  );
});

test("a class where nobody speaks has no turns", () => {
  assert.deepEqual(detectSpeech([microphone("teacher")]), { speaking: [], turns: [] });
  assert.deepEqual(detectSpeech([]), { speaking: [], turns: [] });
});

test("the cursor gives the first speaker the floor early and keeps the latest first", () => {
  const at = createSpeechCursor(detectSpeech([microphone("teacher", [1_000, 6_000]), microphone("student", [7_000, 11_000])]));
  assert.deepEqual(at(0), { speaking: new Set(), floor: ["teacher"] });
  assert.deepEqual(at(2_000), { speaking: new Set(["teacher"]), floor: ["teacher"] });
  assert.deepEqual(at(8_000), { speaking: new Set(["student"]), floor: ["student", "teacher"] });
  assert.deepEqual(at(12_000), { speaking: new Set(), floor: ["student", "teacher"] });
});

test("a microphone that joined late is measured from when it joined", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chalk-voice-"));
  try {
    // One second of a loud tone, then one second of silence, joined three seconds in.
    const samples = Int16Array.from({ length: 96_000 }, (_, index) => (index < 48_000 ? Math.round(16_000 * Math.sin(index / 10)) : 0));
    const header = Buffer.alloc(44);
    header.write("RIFF", 0, "latin1");
    header.write("WAVEfmt ", 8, "latin1");
    header.write("data", 36, "latin1");
    header.writeUInt32LE(samples.byteLength, 40);
    const path = join(directory, "late.wav");
    await writeFile(path, Buffer.concat([header, Buffer.from(samples.buffer)]));
    const media = { clock: { durationMs: 6_000 }, sources: [{ kind: "microphone", sourceId: "late", participantId: "student", sampleRateHz: 48_000, startMs: 3_000 }] };
    const [track] = await readVoiceTracks(media as unknown as DecodedMediaIndexV1, () => path);
    const loud = [...track!.decibels].flatMap((level, window) => (level > -20 ? [window] : []));
    assert.deepEqual([loud.at(0), loud.at(-1), track!.decibels.length], [30, 39, 60]);
  } finally {
    await rm(directory, { recursive: true });
  }
});
