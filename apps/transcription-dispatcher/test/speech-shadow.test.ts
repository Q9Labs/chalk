import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ProviderResult } from "../src/provider-types.js";
import { measureSpeech } from "../src/speech-shadow.js";
import { logSpeech } from "../src/transcriber.js";
import type { DispatcherDependencies } from "../src/types.js";
import { directOgg } from "./ogg-fixture.js";

// Four seconds of a person reading, then four of noise as loud as talking. The reading is from Google FLEURS (en_us), CC BY 4.0.
const talkingThenNoise = new Uint8Array(readFileSync(new URL("./fixtures/talking-then-noise.ogg", import.meta.url)));

function heard(...words: Array<[start: number, word: string]>): ProviderResult {
  return { text: "", segments: [], words: words.map(([start, word]) => ({ startSeconds: start, endSeconds: start + 0.2, word })), provider: "openrouter", model: "model", versionContract: "v1" };
}

describe("measuring what sending only talking would save", () => {
  it("keeps the talking, drops the noise and says where words would be lost, without naming them", async () => {
    const fields = await measureSpeech(talkingThenNoise, 60, heard([2, "secret"], [3, "سلام"], [6.5, "thanks"]));
    expect(fields).toMatchObject({ words: 3, latin_words: 2, arabic_words: 1, devanagari_words: 0, lost_words_50: 1, lost_at_ms_50: "6500", lost_words_15_note80: 1 });
    expect(fields.sent_ms).toBeGreaterThan(8_000);
    expect(fields.kept_ms_50).toBeGreaterThan(3_000);
    expect(fields.kept_ms_50).toBeLessThan(4_800);
    expect(JSON.stringify(fields)).not.toMatch(/secret|سلام|thanks/u);
  });

  it("finds a word again in sound that was packed from two stretches", async () => {
    // The batch holds 0.84 to 2.16 s and 4.34 to 5.66 s of the microphone's sound; its frame repeated is a hum, not talking.
    const fields = await measureSpeech(directOgg(), 60, heard([1, "a"], [5, "b"]));
    expect(fields).toMatchObject({ sent_ms: 2_640, kept_ms_50: 0, lost_words_50: 2, lost_at_ms_50: "1000 5000" });
    // A hum is a held note, so the rules made for recitation keep it.
    expect(fields).toMatchObject({ lost_words_15_note90: 0, lost_words_15_note80: 0 });
  });

  it("only logs a measurement that failed, and leaves it out when the function is nearly out of time", async () => {
    const events: Array<[string, unknown]> = [];
    const logger = { info: (event: string, fields: unknown) => void events.push([event, fields]), warn: (event: string, fields: unknown) => void events.push([event, fields]) };
    const measured = (measureSpeech: DispatcherDependencies["measureSpeech"], left: number) =>
      logSpeech("job-1", talkingThenNoise, heard(), { getRemainingTimeInMillis: () => left }, { config: { timeoutReserveMs: 60_000, provider: { maxAudioSeconds: 60 } }, measureSpeech } as unknown as DispatcherDependencies, logger);
    await measured(async () => Promise.reject(new Error("https://bucket.example/secret")), 600_000);
    await measured(async () => ({ words: 1 }), 600_000);
    await measured(async () => ({ words: 2 }), 30_000);
    expect(events).toEqual([
      ["speech_shadow_failed", { job_id: "job-1", reason: "Error" }],
      ["speech_shadow", { job_id: "job-1", words: 1 }],
    ]);
  });
});
