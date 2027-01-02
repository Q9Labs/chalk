import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exportProof } from "./proofs.mjs";
import { proveRecordingEnd } from "./recording-end.mjs";

const hasFfmpeg = ["ffmpeg", "ffprobe"].every((program) => spawnSync(program, ["-version"]).status === 0);
const held = { startMs: 1_000_000, endMs: 1_010_000 };

// Twelve seconds of noise in place of speech, then the tone for as long as `sound` lasts, and a picture that lasts `picture` seconds.
function recording(directory, { sound, picture = sound }) {
  const file = join(directory, `${sound}-${picture}.mp4`);
  const noise = "anoisesrc=r=48000:a=0.3:c=pink:seed=7:d=12";
  const inputs = ["-f", "lavfi", "-i", `color=c=black:s=640x360:r=15:d=${picture}`, "-f", "lavfi", "-i", noise, "-f", "lavfi", "-i", `sine=frequency=1500:sample_rate=48000:d=${sound - 12}`];
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...inputs, "-filter_complex", "[1:a][2:a]concat=n=2:v=0:a=1[a]", "-map", "0:v", "-map", "[a]", "-c:v", "libx264", "-c:a", "aac", file]);
  const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file], { encoding: "utf8" }));
  return [file, held, probe];
}

test("a Recording more than 2 s shorter than its call fails, in sound or in picture", { skip: !hasFfmpeg && "ffmpeg is not installed" }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "recording-end-"));
  try {
    assert.ok(Math.abs(await proveRecordingEnd(...recording(directory, { sound: 22 }))) < 150);
    assert.ok(Math.abs((await proveRecordingEnd(...recording(directory, { sound: 21 }))) + 1000) < 150);
    // What the new recorder loses behind the old API.
    await assert.rejects(proveRecordingEnd(...recording(directory, { sound: 18 })), /ends (39|40)\d\d ms before the call, beyond 2000 ms/);
    await assert.rejects(proveRecordingEnd(...recording(directory, { sound: 22, picture: 17 })), /ends (49|50)\d\d ms before the call, beyond 2000 ms/);
    await assert.rejects(proveRecordingEnd(...recording(directory, { sound: 12.5 })), /does not carry the tone held for the last 10 s/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the daily check's Export fails when the Recording loses the last 4 s of the call", { skip: !hasFfmpeg && "ffmpeg is not installed" }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "recording-end-export-"));
  try {
    const [file, endTone, probe] = recording(directory, { sound: 18 });
    const url = "data:video/mp4;base64," + (await readFile(file, "base64"));
    const run = { directory, endTone, tenantPath: "", recordingId: "recording", signal: new AbortController().signal, apiRequest: async (_method, path) => (path.endsWith("/download-url") ? { url } : { export: { status: "ready" } }) };
    const execute = async (program, args) => (program === "ffprobe" ? JSON.stringify(probe) : args[0] === "-list" ? "Font: Any\n  glyphs: /any.ttf" : "");
    await assert.rejects(exportProof(run, execute), /ends (39|40)\d\d ms before the call, beyond 2000 ms/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
