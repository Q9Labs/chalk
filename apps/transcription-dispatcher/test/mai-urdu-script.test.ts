import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MaiTranscribeProvider } from "../src/mai-provider.js";
import type { ProviderScriptUnconverted } from "../src/provider-types.js";

const policy = { timeoutMs: 5000, maxAudioBytes: 1_000_000, maxAudioSeconds: 60, maxResponseBytes: 100_000, maxTextChars: 10_000, maxSegments: 100, maxWords: 1000, maxRetries: 0, retryBaseDelayMs: 0, retryMaxDelayMs: 0, circuitFailureThreshold: 3, circuitCooldownMs: 1000 };
const audio = new Uint8Array(readFileSync(new URL("./fixtures/mai-speech.flac", import.meta.url)));
const text = "जिसमें मेरा";

async function transcribeWith(replies: string[]) {
  const asked: unknown[] = [];
  const reports: ProviderScriptUnconverted[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url.endsWith("audio/transcriptions")) {
      const words = text.split(" ").map((word, index) => ({ start: index * 0.2, end: index * 0.2 + 0.2, word }));
      return Response.json({ text, segments: [{ start: 0, end: 0.4, text }], words, usage: { cost: 0.001 } });
    }
    asked.push(await request.json());
    const content = replies[Math.min(asked.length, replies.length) - 1];
    return Response.json({ choices: [{ message: { content } }], usage: { cost: 0.001 } });
  };
  const provider = new MaiTranscribeProvider({ fetch: fetchImpl, token: "token", policy });
  const result = await provider.transcribe({ audio, contentType: "audio/flac", chunkId: "test", transcriptLanguage: { mode: "auto" }, onScriptUnconverted: (report) => reports.push(report) });
  return { result, asked, reports };
}

describe("Urdu script conversion", () => {
  it("asks again only for the word a reply left in mixed script", async () => {
    const { result, asked, reports } = await transcribeWith(['{"tokens":["جسमें","میرا"]}', '{"tokens":["جس میں"]}']);
    expect(result.text).toBe("جس میں میرا");
    expect(result.providerReportedCostUsd).toBeCloseTo(0.003);
    expect(asked).toHaveLength(2);
    expect(asked[0]).toMatchObject({ model: "deepseek/deepseek-v4-flash-0731", provider: { zdr: true, data_collection: "deny" } });
    expect(asked[1]).toMatchObject({ messages: [{}, { content: '["जिसमें"]' }] });
    expect(reports).toEqual([]);
  });

  it.each([
    ['{"tokens":["میرا"]}', "wrong_token_count"],
    ["not json", "malformed_reply"],
    ['{"tokens":["jismein","mera"]}', "not_urdu_script"],
    ['{"tokens":["جسि","میرाا"]}', "not_urdu_script"],
  ])("keeps the transcript when every reply is %s", async (reply, reason) => {
    const { result, asked, reports } = await transcribeWith([reply]);
    expect(result.text).toBe(text);
    expect(asked).toHaveLength(3);
    expect(reports).toEqual([{ tokens: 2, unconverted: 2, reason }]);
  });
});
