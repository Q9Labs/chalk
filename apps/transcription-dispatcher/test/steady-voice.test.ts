import { describe, expect, it } from "vitest";
import { heldNotes, voicePitch } from "../src/steady-voice.js";

const RATE = 16_000;

function sound(seconds: number, sample: (time: number) => number): Float32Array {
  return Float32Array.from({ length: seconds * RATE }, (_, index) => sample(index / RATE));
}

function heldShare(pcm: Float32Array): number {
  const held = heldNotes(voicePitch(pcm), 0.8);
  return held.reduce((sum, chunk) => sum + chunk, 0) / held.length;
}

/** A voice holding a note, with overtones and a slow vibrato. */
function chant(time: number, pitch = 160): number {
  const phase = 2 * Math.PI * pitch * time + 1.5 * Math.sin(2 * Math.PI * 5 * time);
  return 0.1 * (Math.sin(phase) + 0.6 * Math.sin(2 * phase) + 0.3 * Math.sin(3 * phase));
}

function noise(): () => number {
  let state = 1;
  return () => {
    state = (state * 48_271) % 2_147_483_647;
    return (state / 2_147_483_647 - 0.5) * 0.4;
  };
}

describe("hearing a held note", () => {
  it("hears a chant in a low and a high voice, however quiet", () => {
    for (const pitch of [90, 160, 420]) expect(heldShare(sound(2, (time) => chant(time, pitch)))).toBeGreaterThan(0.9);
    expect(heldShare(sound(2, (time) => chant(time) / 100))).toBeGreaterThan(0.9);
  });

  it("does not take a hiss, silence or a short beep for one", () => {
    expect(heldShare(sound(2, noise()))).toBe(0);
    expect(heldShare(sound(2, () => 0))).toBe(0);
    expect(heldShare(sound(2, (time) => (time > 1 && time < 1.08 ? chant(time) : 0)))).toBe(0);
  });
});
