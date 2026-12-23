import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ProviderError } from "../src/errors.js";
import { MaiTranscribeProvider } from "../src/mai-provider.js";
import type { ProviderRequest } from "../src/provider-types.js";

// The body OpenRouter returned on 10 Nov 2026 when three chunks of one recording were in flight together on a nearly empty credit.
const observed = {
  error: {
    message: "This request would exceed your available credits given your current in-flight requests. Retry after in-flight requests settle, or add credits.",
    code: 402,
    metadata: { reason: "in_flight_budget_exhausted", limit_source: "openrouter_in_flight_budget" },
  },
};
const policy = { timeoutMs: 5000, maxAudioBytes: 1_000_000, maxAudioSeconds: 60, maxResponseBytes: 100_000, maxTextChars: 10_000, maxSegments: 100, maxWords: 1000, maxRetries: 0, retryBaseDelayMs: 0, retryMaxDelayMs: 0, circuitFailureThreshold: 5, circuitCooldownMs: 1000 };
const audio = new Uint8Array(readFileSync(new URL("./fixtures/mai-speech.flac", import.meta.url)));

describe("an OpenRouter 402 on a recording chunk", () => {
  it("becomes a retryable provider error that names the refusal reason", async () => {
    const fetchImpl: typeof fetch = async () => new Response(JSON.stringify(observed), { status: 402, headers: { "content-type": "application/json" } });
    const provider = new MaiTranscribeProvider({ fetch: fetchImpl, token: "token", policy });
    const failure = await provider.transcribe({ audio, contentType: "audio/flac", chunkId: "test", transcriptLanguage: { mode: "auto" } }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ProviderError);
    expect(failure).toMatchObject({ kind: "retryable", status: 402, providerCode: "in_flight_budget_exhausted" });
  });

  it("carries the wait OpenRouter asks for", async () => {
    const fetchImpl: typeof fetch = async () => new Response("{}", { status: 429, headers: { "retry-after": "120" } });
    const provider = new MaiTranscribeProvider({ fetch: fetchImpl, token: "token", policy });
    const failure = await provider.transcribe({ audio, contentType: "audio/flac", chunkId: "test", transcriptLanguage: { mode: "auto" } }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ kind: "retryable", status: 429, retryAfterMs: 120_000 });
  });
});

describe("MAI language hints", () => {
  const cases: [ProviderRequest["transcriptLanguage"], string | undefined][] = [
    [{ mode: "fixed", language: "hi" }, "hi"],
    [{ mode: "fixed", language: "am" }, undefined],
    [{ mode: "auto" }, undefined],
  ];

  it("sends a quiet but nonzero track instead of marking it silent", async () => {
    const quietAudio = new Uint8Array(readFileSync(new URL("./fixtures/mai-quiet.flac", import.meta.url)));
    const fetchImpl: typeof fetch = async () => Response.json({ text: "", segments: [], usage: { cost: 0.0001 } });
    const provider = new MaiTranscribeProvider({ fetch: fetchImpl, token: "token", policy });
    const result = await provider.transcribe({ audio: quietAudio, contentType: "audio/flac", chunkId: "quiet", transcriptLanguage: { mode: "fixed", language: "en" } });
    expect(result.providerReportedCostUsd).toBe(0.0001);
  });

  it.each(cases)("transcribes %j and records usage.cost", async (transcriptLanguage, hint) => {
    const text = hint === "hi" ? "नमस्ते" : "hello";
    const requests: URL[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      requests.push(new URL(request.url));
      const body: unknown = await request.json();
      expect(body).toMatchObject({
        model: "microsoft/mai-transcribe-2.5",
        input_audio: { format: "wav" },
        provider: { zdr: true, data_collection: "deny" },
        ...(hint ? { language: hint } : {}),
      });
      if (!hint) expect(body).not.toHaveProperty("language");
      return Response.json({
        text,
        segments: [{ start: 0, end: 0.5, text }],
        words: [{ start: 0, end: 0.5, word: text }],
        usage: { cost: 0.0001 },
      });
    };
    const provider = new MaiTranscribeProvider({ fetch: fetchImpl, token: "token", policy });
    const result = await provider.transcribe({ audio, contentType: "audio/flac", chunkId: "test", ...(transcriptLanguage ? { transcriptLanguage } : {}) });
    expect(requests.map((url) => url.href)).toEqual(["https://openrouter.ai/api/v1/audio/transcriptions"]);
    expect(result).toMatchObject({ text, provider: "openrouter", model: "microsoft/mai-transcribe-2.5", providerReportedCostUsd: 0.0001 });
  });
});
