import { parseJson, readProviderBody, valueAt } from "./provider-response.js";
import type { ProviderResult } from "./provider-types.js";

// Cloudflare marks some 408 and 429 answers as transient by code; every 5xx is transient.
const CLOUDFLARE_TRANSIENT_CODES = new Map<number, readonly string[]>([
  [408, ["3007", "3008"]],
  [429, ["3040"]],
]);

export function classifyProviderStatus(status: number, provider: ProviderResult["provider"], code?: string): "retryable" | "nonretryable" {
  if (provider === "cloudflare") {
    const transient = status >= 500 || (code !== undefined && CLOUDFLARE_TRANSIENT_CODES.get(status)?.includes(code));
    return transient ? "retryable" : "nonretryable";
  }
  if (status === 408 || status === 425 || status === 429 || status >= 500) return "retryable";
  // OpenRouter answers 402 while the account credit is short, for example during an automatic reload, so a later attempt can succeed.
  return provider === "openrouter" && status === 402 ? "retryable" : "nonretryable";
}

// The control plane never waits longer than an hour between tries of a refused chunk, so a longer or broken header does not either.
const MAX_RETRY_AFTER_MS = 3_600_000;

/** The wait in a Retry-After header, which holds seconds or an HTTP date. Undefined when it is absent, past or unreadable. */
export function retryAfterMs(response: Response, now = Date.now()): number | undefined {
  const header = response.headers.get("retry-after")?.trim();
  if (!header) return undefined;
  const wait = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now;
  return Number.isFinite(wait) && wait > 0 ? Math.min(wait, MAX_RETRY_AFTER_MS) : undefined;
}

// OpenRouter names why it refused a request in error.metadata.reason (for example in_flight_budget_exhausted), or only in error.metadata.limit_source when a budget such as the key's own limit is spent (openrouter_key_limit). Only a short snake_case word or number is kept, so the body's free text never reaches a log.
const REASON_WORD = /^(?:[a-z][a-z_]{0,63}|\d{1,6})$/;

export function isReasonWord(value: string): boolean {
  return REASON_WORD.test(value);
}

export async function openRouterReason(response: Response): Promise<string | undefined> {
  try {
    const metadata = valueAt(parseJson(await readProviderBody(response, 4096)), "error", "metadata");
    return reasonWord(valueAt(metadata, "reason")) ?? reasonWord(valueAt(metadata, "limit_source"));
  } catch {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
}

function reasonWord(value: unknown): string | undefined {
  return typeof value === "string" && isReasonWord(value) ? value : undefined;
}
