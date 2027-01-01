import { parseJson, readProviderBody, valueAt } from "./provider-response.js";
import type { ProviderPolicy, ProviderResult } from "./provider-types.js";

const MODEL = "cohere/transcribe-2-nano";
const MIN_WORDS = 20;
// One batch in twenty is about $0.03 a day.
const SAMPLE_ONE_IN = 20;
// Well inside the time the function keeps in reserve, so a slow trial never cuts off the jobs beside it.
const TIMEOUT_MS = 20_000;
const NOT_LATIN = /(?!\p{Script=Latin})\p{L}/u;

interface Options {
  fetch: typeof fetch;
  token: string;
  policy: Pick<ProviderPolicy, "maxResponseBytes">;
}

/**
 * Sends a sample of the batches MAI heard as English to a model at under a third of the price, and says how far its
 * words are from MAI's. Counts only, never a word. Undefined when this batch is not in the sample.
 */
export async function tryCheaperModel(jobId: string, audio: Uint8Array, result: ProviderResult, { fetch, token, policy }: Options): Promise<Record<string, string | number> | undefined> {
  const mai = spoken(result.text);
  if (!sampled(jobId) || mai.length < MIN_WORDS || result.language !== "en" || NOT_LATIN.test(result.text)) return undefined;
  const startedAt = performance.now();
  const response = await fetch("https://openrouter.ai/api/v1/audio/transcriptions", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, input_audio: { data: Buffer.from(audio).toString("base64"), format: "ogg" }, language: "en", provider: { zdr: true, data_collection: "deny" } }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) return { model: MODEL, status: response.status };
  const body = parseJson(await readProviderBody(response, policy.maxResponseBytes));
  const text = valueAt(body, "text");
  const cost = valueAt(body, "usage", "cost");
  if (typeof text !== "string") return { model: MODEL, status: response.status };
  const other = spoken(text);
  return { model: MODEL, mai_words: mai.length, words: other.length, different_words: differences(mai, other), ...(typeof cost === "number" ? { cost_usd: cost } : {}), took_ms: Math.round(performance.now() - startedAt) };
}

/** Decided by the job's own ID, so the sample is the same whenever a job runs again. */
function sampled(jobId: string): boolean {
  return Number.parseInt(jobId.slice(0, 8), 16) % SAMPLE_ONE_IN === 0;
}

/** Words as they are said, so "Okay," and "okay" are the same. */
function spoken(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[’']/gu, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** The fewest words to change, add or drop to turn one list into the other. */
export function differences(left: string[], right: string[]): number {
  let row = Array.from({ length: right.length + 1 }, (_, index) => index);
  left.forEach((word, index) => {
    const next = [index + 1];
    right.forEach((other, at) => next.push(Math.min(row[at + 1]! + 1, next[at]! + 1, row[at]! + (word === other ? 0 : 1))));
    row = next;
  });
  return row[right.length]!;
}
