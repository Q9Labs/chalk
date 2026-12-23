import { ProviderError, providerSchemaError } from "./errors.js";
import { classifyProviderStatus, openRouterReason, retryAfterMs } from "./provider-failure.js";
import { parseJson, parseProviderResponse, parseProviderResult, readProviderBody, valueAt } from "./provider-response.js";
import { prepareSpeechAudio, type SpeechBatch } from "./speech-audio.js";
import type { ProviderPolicy, ProviderRequest, ProviderResult, ScriptFailureReason, TranscriptionProvider } from "./provider-types.js";

const MODEL = "microsoft/mai-transcribe-2.5";
const VERSION = "openrouter-mai-2.5-urdu.v1";
const CONVERSION_MODEL = "deepseek/deepseek-v4-flash-0731";
// Words a reply got wrong are asked again in smaller batches, which a model keeps aligned more easily.
const CONVERSION_BATCH_SIZES = [100, 20, 5];
// \p{M} alone would also let Devanagari vowel signs through.
const URDU_TOKEN = /^(?!.*\p{Script=Devanagari})[\p{Script=Arabic}\p{M}\p{N}\p{P}\s]+$/su;
const DEVANAGARI = /\p{Script=Devanagari}[\p{Script=Devanagari}\p{M}]*/gu;
// Microsoft documents these codes for MAI-Transcribe-2, and 2.5 accepts them too. Chalk also accepts legacy Whisper codes.
const MAI_LANGUAGES: ReadonlySet<string> = new Set([
  "af",
  "ar",
  "as",
  "az",
  "bg",
  "bn",
  "bs",
  "ca",
  "cs",
  "da",
  "de",
  "el",
  "en",
  "es",
  "et",
  "fa",
  "fi",
  "fil",
  "fr",
  "gl",
  "gu",
  "he",
  "hi",
  "hu",
  "hy",
  "id",
  "is",
  "it",
  "ja",
  "kk",
  "kn",
  "ko",
  "lt",
  "lv",
  "mk",
  "ml",
  "mr",
  "ms",
  "nb",
  "ne",
  "nl",
  "or",
  "pa",
  "pl",
  "pt",
  "ro",
  "ru",
  "sk",
  "sl",
  "sv",
  "sw",
  "ta",
  "te",
  "th",
  "tr",
  "uk",
  "ur",
  "vi",
  "yue",
  "zh",
]);

interface Options {
  fetch: typeof fetch;
  token: string;
  policy: ProviderPolicy;
}

function checkRequest(request: ProviderRequest, policy: ProviderPolicy): void {
  if ((request.contentType !== "audio/flac" && request.contentType !== "audio/ogg") || !request.audio.length || request.audio.length > policy.maxAudioBytes) throw providerSchemaError("invalid MAI audio source", "audio", "bounded renderer FLAC or direct Ogg Opus", undefined);
}

function exceedsOutputBounds(policy: ProviderPolicy, output: { readonly segments: number; readonly words: number; readonly text: string }): boolean {
  return output.segments > policy.maxSegments || output.words > policy.maxWords || output.text.length > policy.maxTextChars;
}

export class MaiTranscribeProvider implements TranscriptionProvider {
  readonly name = "openrouter" as const;
  constructor(private readonly options: Options) {}

  async transcribe(request: ProviderRequest): Promise<ProviderResult> {
    const { policy } = this.options;
    checkRequest(request, policy);
    const prepared = await prepareSpeechAudio(request.audio, policy.maxAudioSeconds, request.contentType);
    const segments: ProviderResult["segments"] = [];
    const words: NonNullable<ProviderResult["words"]> = [];
    const texts: string[] = [];
    let language: string | undefined;
    let cost = 0;
    let speechMs = 0;
    for (const batch of prepared.batches) {
      if (request.signal?.aborted) throw new ProviderError("MAI request timed out or was canceled", "timeout");
      const done = await this.transcribeBatch(batch, request);
      cost += done.cost;
      language = done.result.language ?? language;
      texts.push(done.result.text);
      segments.push(...done.result.segments);
      words.push(...(done.result.words ?? []));
      speechMs += Math.round(batch.durationSeconds * 1000);
      if (exceedsOutputBounds(policy, { segments: segments.length, words: words.length, text: texts.join(" ") })) throw providerSchemaError("MAI chunk exceeded output bounds", "result", "bounded chunk transcript", undefined);
    }
    return { provider: this.name, model: MODEL, versionContract: VERSION, text: texts.join(" "), segments, words, ...(language ? { language } : {}), durationMs: speechMs, providerReportedCostUsd: cost, quality: { segmentCount: segments.length, wordCount: words.length } };
  }

  /** Transcribes one batch of packed speech and maps its timings back onto the source audio. */
  private async transcribeBatch(batch: SpeechBatch, request: ProviderRequest): Promise<{ result: ProviderResult; cost: number }> {
    const { policy } = this.options;
    const fixedLanguage = request.transcriptLanguage?.mode === "fixed" ? request.transcriptLanguage.language : undefined;
    const response = await this.post(
      "audio/transcriptions",
      {
        model: MODEL,
        input_audio: { data: Buffer.from(batch.audio).toString("base64"), format: batch.format },
        ...(fixedLanguage && MAI_LANGUAGES.has(fixedLanguage) ? { language: fixedLanguage } : {}),
        response_format: "verbose_json",
        timestamp_granularities: ["segment", "word"],
      },
      request.signal,
    );
    let cost = 0;
    let returnedWords = false;
    const parsed = await parseProviderResponse(response, policy.maxResponseBytes, (body) => {
      cost += reportedCost(body);
      const words = valueAt(body, "words");
      returnedWords = Array.isArray(words) && words.length > 0;
      return parseProviderResult(body, {
        provider: this.name,
        model: MODEL,
        versionContract: VERSION,
        maxTextChars: policy.maxTextChars,
        maxSegments: policy.maxSegments,
        maxWords: policy.maxWords,
        audioSeconds: batch.durationSeconds,
        onTimingRepair: request.onTimingRepair,
      });
    });
    // Words MAI returned but the parser repaired away (blank or inverted) leave their segments on their own text below.
    if (parsed.text.trim() && !returnedWords) throw providerSchemaError("MAI omitted requested word timestamps", "words", "nonempty timed words for speech", undefined);
    const timed = keepUntimedSegmentText(parsed);
    const converted = fixedLanguage === undefined || fixedLanguage === "ur" ? await this.convertScript(timed, request) : { result: timed, cost: 0 };
    const toSource = <Timed extends { startSeconds: number; endSeconds: number }>(item: Timed): Timed => ({ ...item, startSeconds: batch.sourceSeconds(item.startSeconds, "start"), endSeconds: batch.sourceSeconds(item.endSeconds, "end") });
    const { words } = converted.result;
    // Mapping onto the source can still collapse a word at a span edge, so coverage is checked again on source time.
    return {
      cost: cost + converted.cost,
      result: keepUntimedSegmentText({ ...converted.result, segments: converted.result.segments.map(toSource), ...(words ? { words: words.map(toSource) } : {}) }),
    };
  }

  private async convertScript(result: ProviderResult, request: ProviderRequest): Promise<{ result: ProviderResult; cost: number }> {
    const tokens = [...new Set([result.text, ...result.segments.map((s) => s.text), ...(result.words ?? []).map((w) => w.word)].flatMap((text) => text.match(DEVANAGARI) ?? []))];
    if (!tokens.length) return { result, cost: 0 };
    const lookup = new Map<string, string>();
    let cost = 0;
    let reason: ScriptFailureReason | undefined;
    for (const batchSize of CONVERSION_BATCH_SIZES) {
      const remaining = tokens.filter((token) => !lookup.has(token));
      for (let start = 0; start < remaining.length; start += batchSize) {
        const batch = remaining.slice(start, start + batchSize);
        const reply = await this.requestUrduTokens(batch, request.signal);
        cost += reply.cost;
        if (reply.tokens?.length !== batch.length) {
          reason = reply.tokens ? "wrong_token_count" : "malformed_reply";
          continue;
        }
        for (const [index, token] of batch.entries()) {
          const urdu = reply.tokens[index]?.replace(/\p{Cf}/gu, "").trim() ?? "";
          if (URDU_TOKEN.test(urdu)) lookup.set(token, urdu);
          else reason = "not_urdu_script";
        }
      }
      if (lookup.size === tokens.length) break;
    }
    // A few words left in Devanagari are better than losing the whole transcript.
    if (reason && lookup.size < tokens.length) request.onScriptUnconverted?.({ tokens: tokens.length, unconverted: tokens.length - lookup.size, reason });
    const convert = (text: string) => text.replace(DEVANAGARI, (token) => lookup.get(token) ?? token).replace(/[।॥]/gu, "۔");
    return {
      cost,
      result: { ...result, text: convert(result.text), language: "ur", segments: result.segments.map((segment) => ({ ...segment, text: convert(segment.text) })), ...(result.words ? { words: result.words.map((word) => ({ ...word, word: convert(word.word) })) } : {}) },
    };
  }

  private async requestUrduTokens(tokens: string[], signal: AbortSignal | undefined): Promise<{ tokens: string[] | undefined; cost: number }> {
    const response = await this.post(
      "chat/completions",
      {
        model: CONVERSION_MODEL,
        temperature: 0,
        max_tokens: 4096,
        reasoning: { enabled: false },
        response_format: { type: "json_schema", json_schema: { name: "urdu_script", strict: true, schema: { type: "object", properties: { tokens: { type: "array", items: { type: "string" } } }, required: ["tokens"], additionalProperties: false } } },
        messages: [
          { role: "system", content: 'Transliterate each Devanagari word into Urdu script. Do not translate, add or omit words. Return JSON {"tokens":[...]} in the exact input order, one Urdu string per word. Example: मेरा becomes میرا. Never return Devanagari or Latin letters.' },
          { role: "user", content: JSON.stringify(tokens) },
        ],
      },
      signal,
    );
    const body = parseJson(await readProviderBody(response, this.options.policy.maxResponseBytes));
    return { tokens: conversionTokens(body), cost: reportedCost(body) };
  }

  private async post(path: string, body: object, parent: AbortSignal | undefined): Promise<Response> {
    const signal = AbortSignal.any([AbortSignal.timeout(this.options.policy.timeoutMs), ...(parent ? [parent] : [])]);
    try {
      const response = await this.options.fetch(`https://openrouter.ai/api/v1/${path}`, { method: "POST", headers: { authorization: `Bearer ${this.options.token}`, "content-type": "application/json" }, body: JSON.stringify({ ...body, provider: { zdr: true, data_collection: "deny" } }), signal });
      if (!response.ok) {
        const wait = retryAfterMs(response);
        const providerCode = await openRouterReason(response);
        throw new ProviderError("OpenRouter request failed", classifyProviderStatus(response.status, "openrouter"), { status: response.status, ...(providerCode === undefined ? {} : { providerCode }), ...(wait === undefined ? {} : { retryAfterMs: wait }) });
      }
      return response;
    } catch (error) {
      if (signal?.aborted) throw new ProviderError("MAI request timed out or was canceled", "timeout");
      throw error;
    }
  }
}

function reportedCost(body: unknown): number {
  const cost = valueAt(body, "usage", "cost");
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0 || cost > 1000) throw providerSchemaError("OpenRouter omitted bounded usage cost", "usage.cost", "finite USD cost", undefined);
  return cost;
}

/** Undefined when the model's reply does not hold a bounded token list. */
function conversionTokens(body: unknown): string[] | undefined {
  const choices = valueAt(body, "choices");
  const content = Array.isArray(choices) ? valueAt(choices[0], "message", "content") : undefined;
  if (typeof content !== "string") return undefined;
  let reply: unknown;
  try {
    reply = JSON.parse(content);
  } catch {
    return undefined;
  }
  const tokens = valueAt(reply, "tokens");
  return Array.isArray(tokens) && tokens.every((token: unknown): token is string => typeof token === "string" && token.length <= 256) ? tokens : undefined;
}

/**
 * Partial word timestamps must not discard the rest of a provider segment: a segment whose words do not spell its text keeps
 * its own text. A word with no duration left cannot place itself in a cue, so it does not count toward the spelling.
 */
function keepUntimedSegmentText(result: ProviderResult): ProviderResult {
  return {
    ...result,
    segments: result.segments.map((segment) => {
      const timedText = (result.words ?? [])
        .filter((word) => word.endSeconds > word.startSeconds && word.startSeconds < segment.endSeconds && word.endSeconds > segment.startSeconds)
        .map((word) => word.word)
        .join(" ");
      return lexicalText(timedText) === lexicalText(segment.text) ? segment : { ...segment, useSegmentText: true as const };
    }),
  };
}

function lexicalText(text: string): string {
  return text.normalize("NFKC").replace(/[\p{P}\p{Z}\s]/gu, "");
}
