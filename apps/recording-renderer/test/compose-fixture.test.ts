import assert from "node:assert/strict";
import test from "node:test";
import { parseArguments } from "../src/compose-fixture.js";

test("the fixture takes its size and length, and refuses what it cannot render", () => {
  assert.deepEqual(parseArguments(["--output", "/tmp/lesson", "--duration-ms", "60000"]), { outputDirectory: "/tmp/lesson", width: 1_280, height: 720, durationMs: 60_000, fps: 15 });
  assert.throws(() => parseArguments(["--output", "lesson"]), /usage/);
  assert.throws(() => parseArguments(["--output"]), /usage/);
  assert.throws(() => parseArguments(["--output", "/tmp/lesson", "--duration-ms", "500"]), /at least 10000/);
});
