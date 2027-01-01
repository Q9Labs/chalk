import { describe, expect, it } from "vitest";
import { differences, tryCheaperModel } from "../src/model-trial.js";
import type { ProviderResult } from "../src/provider-types.js";
import { policy } from "./ogg-fixture.js";

const IN_SAMPLE = "00000014-0000-4000-8000-000000000000";
const OUT_OF_SAMPLE = "00000015-0000-4000-8000-000000000000";
const sentence = "Okay, so today we're going to read the next page together and then you will answer all of the questions about it".split(" ");

function heard(words: string[], language = "en"): ProviderResult {
  return { text: words.join(" "), language, segments: [], provider: "openrouter", model: "model", versionContract: "v1" };
}

function openRouter(reply: () => Response) {
  const requests: unknown[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return reply();
  };
  return { requests, options: { fetch, token: "token", policy } };
}

describe("trying a cheaper model on batches that are already transcribed", () => {
  it("compares its words with MAI's without naming any", async () => {
    const text = sentence.join(" ").replace("Okay,", "okay").replace("page", "pages");
    const { requests, options } = openRouter(() => Response.json({ text, usage: { cost: 0.0005 } }));
    const fields = await tryCheaperModel(IN_SAMPLE, new Uint8Array([1, 2]), heard(sentence), options);
    expect(fields).toMatchObject({ mai_words: sentence.length, words: sentence.length, different_words: 1, cost_usd: 0.0005 });
    expect(JSON.stringify(fields)).not.toMatch(/okay|page/iu);
    expect(requests).toEqual([expect.objectContaining({ model: "cohere/transcribe-2-nano", language: "en", provider: { zdr: true, data_collection: "deny" } })]);
  });

  it("sends nothing for a batch outside the sample, in another language or script, or with few words", async () => {
    const { requests, options } = openRouter(() => Response.json({}));
    expect(await tryCheaperModel(OUT_OF_SAMPLE, new Uint8Array(), heard(sentence), options)).toBeUndefined();
    expect(await tryCheaperModel(IN_SAMPLE, new Uint8Array(), heard([...sentence, "سلام"]), options)).toBeUndefined();
    expect(await tryCheaperModel(IN_SAMPLE, new Uint8Array(), heard(sentence, "es"), options)).toBeUndefined();
    expect(await tryCheaperModel(IN_SAMPLE, new Uint8Array(), heard(sentence.slice(0, 5)), options)).toBeUndefined();
    expect(requests).toEqual([]);
  });

  it("logs a refusal by its status only", async () => {
    const { options } = openRouter(() => new Response("secret", { status: 402 }));
    expect(await tryCheaperModel(IN_SAMPLE, new Uint8Array(), heard(sentence), options)).toEqual({ model: "cohere/transcribe-2-nano", status: 402 });
  });

  it("counts changed, added and dropped words", () => {
    expect(differences(["a", "b", "c"], ["a", "x", "c", "d"])).toBe(2);
    expect(differences([], ["a"])).toBe(1);
    expect(differences(["a", "b"], [])).toBe(2);
  });
});
