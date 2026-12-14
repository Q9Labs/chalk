import { BodyTooLargeError, readBoundedBody } from "./bounded-body.js";
import { ProviderError, providerSchemaError, providerSchemaFields } from "./errors.js";
import type { ProviderRequest, ProviderResult, ProviderSegment, ProviderWord } from "./provider-types.js";

export async function parseProviderResponse(response: Response, maxBytes: number, parse: (body: unknown) => ProviderResult): Promise<ProviderResult> {
  let size = 0;
  let body: unknown;
  try {
    const bytes = await readProviderBody(response, maxBytes);
    size = bytes.byteLength;
    body = parseJson(bytes);
    return parse(body);
  } catch (error) {
    if (error instanceof ProviderError && error.kind === "schema") {
      const fields = providerSchemaFields(error);
      error.schemaFailure = { ...fields, responseSizeBytes: size || fields.responseSizeBytes, providerRequestId: responseRequestId(response, body) };
    }
    throw error;
  }
}

function responseRequestId(response: Response, body: unknown): string {
  const result = typeof body === "object" && body !== null && "result" in body ? body.result : undefined;
  const candidates = [...requestIds(body), ...requestIds(result), response.headers.get("x-request-id"), response.headers.get("request-id")];
  // Only bounded identifier characters, never arbitrary response strings.
  for (const candidate of candidates) {
    if (typeof candidate === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(candidate)) return candidate;
  }
  return "unavailable";
}

function requestIds(body: unknown): unknown[] {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return [];
  return ["request_id" in body ? body.request_id : undefined, "requestId" in body ? body.requestId : undefined];
}

export function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

/** Follow `path` through nested objects; anything missing along the way gives undefined. */
export function valueAt(value: unknown, ...path: string[]): unknown {
  let current = value;
  for (const key of path) {
    if (!isObject(current) || !(key in current)) return undefined;
    current = Reflect.get(current, key);
  }
  return current;
}

export async function readProviderBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  try {
    return await readBoundedBody(response, maxBytes);
  } catch (error) {
    if (!(error instanceof BodyTooLargeError)) throw error;
    throw providerSchemaError("provider response exceeded bound", "$", "bounded response bytes", error.observedBytes, error.observedBytes);
  }
}

export function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw providerSchemaError("provider response was not JSON", "$", "JSON", "", bytes.byteLength);
  }
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw providerSchemaError(`${label} is invalid`, label, "object", value);
  return value as Record<string, unknown>;
}

function string(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string" || value.length > maxLength) throw providerSchemaError(`${label} is invalid`, label, "bounded string", value);
  return value;
}

function finite(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw providerSchemaError(`${label} is invalid`, label, "finite number", value);
  return value;
}

// Known MAI quirks, each repaired in exactly one place below and reported through onTimingRepair:
// times rounded a hair below zero, codec padding that runs past the end of the uploaded audio,
// confidences rounded just outside [0, 1], zero-length or inverted words, and empty word tokens.
// Anything further off than these slacks is structurally wrong and still fails the chunk.
const NEGATIVE_TIME_SLACK_SECONDS = 0.05;
const AUDIO_END_SLACK_SECONDS = 2;
const CONFIDENCE_SLACK = 0.05;

/** A provider time in seconds, clamped onto [0, audioSeconds] when it is only slightly outside. */
function seconds(value: unknown, label: string, limits: ParseLimits): number {
  const raw = finite(value, label);
  if (raw < -NEGATIVE_TIME_SLACK_SECONDS || raw > limits.audioSeconds + AUDIO_END_SLACK_SECONDS) throw providerSchemaError("provider timing exceeded bound", label, "bounded audio seconds", raw);
  const clamped = Math.min(limits.audioSeconds, Math.max(0, raw));
  if (clamped !== raw) limits.onTimingRepair?.({ fieldPath: label, reason: raw < 0 ? "negative_time" : "past_audio_end", value: raw });
  return clamped;
}

function confidenceField(value: unknown, label: string, limits: ParseLimits): { confidence?: number } {
  if (value === undefined) return {};
  const raw = finite(value, label);
  if (raw < -CONFIDENCE_SLACK || raw > 1 + CONFIDENCE_SLACK) throw providerSchemaError(`${label} is invalid`, label, "number in [0, 1]", value);
  const clamped = Math.min(1, Math.max(0, raw));
  if (clamped !== raw) limits.onTimingRepair?.({ fieldPath: label, reason: "confidence_out_of_range", value: raw });
  return { confidence: clamped };
}

/**
 * The clamped start and end of one timed item. A zero-length item is widened backward by 1 ms, so text
 * at the chunk end survives clipping, and marked repaired. An inverted item is reported and gives undefined.
 */
function timing(row: Record<string, unknown>, label: string, limits: ParseLimits): { startSeconds: number; endSeconds: number; repaired: boolean } | undefined {
  const startSeconds = seconds(row.start, `${label}.start`, limits);
  const endSeconds = seconds(row.end, `${label}.end`, limits);
  if (endSeconds > startSeconds) return { startSeconds, endSeconds, repaired: false };
  const inverted = endSeconds < startSeconds;
  limits.onTimingRepair?.({ fieldPath: `${label}.end`, reason: inverted ? "inverted" : "zero_length", startSeconds, endSeconds });
  if (inverted) return undefined;
  return { startSeconds: Math.max(0, startSeconds - 0.001), endSeconds: Math.max(endSeconds, 0.001), repaired: true };
}

export interface ParseLimits {
  maxTextChars: number;
  maxSegments: number;
  maxWords: number;
  /** Length of the audio actually uploaded. Every time is clamped inside it, so a repaired item never ends past the audio. */
  audioSeconds: number;
  onTimingRepair?: ProviderRequest["onTimingRepair"];
}

function optionalString(value: unknown, label: string, maxLength: number): string | undefined {
  return value === undefined || value === null ? undefined : string(value, label, maxLength);
}

function parseSegments(value: unknown, limits: ParseLimits): ProviderSegment[] {
  if (!Array.isArray(value) || value.length > limits.maxSegments) throw providerSchemaError("provider timings are required", "segments", "bounded array", value);
  const segments: ProviderSegment[] = [];
  for (const [index, item] of value.entries()) {
    let segment = parseSegment(item, index, limits);
    for (let previous = segments.at(-1); previous && segment.startSeconds < previous.endSeconds; previous = segments.at(-1)) {
      limits.onTimingRepair?.({ fieldPath: `segments[${index}].start`, reason: "overlap", startSeconds: segment.startSeconds, endSeconds: segment.endSeconds, previousEndSeconds: previous.endSeconds });
      segment = unionSegments(previous, segment, `segments[${index}].text`, limits.maxTextChars);
      segments.pop();
    }
    segments.push(segment);
  }
  return segments;
}

function parseSegment(item: unknown, index: number, limits: ParseLimits): ProviderSegment {
  const row = object(item, `segments[${index}]`);
  const span = timing(row, `segments[${index}]`, limits);
  // A word can lose its timing because its segment still holds its text; an inverted segment has nothing to fall back on.
  if (!span) {
    const error = providerSchemaError("segment timing is invalid", `segments[${index}].end`, "number at or after start", row.end);
    error.schemaFailure = { ...providerSchemaFields(error), startSeconds: Number(row.start), endSeconds: Number(row.end) };
    throw error;
  }
  return {
    startSeconds: span.startSeconds,
    endSeconds: span.endSeconds,
    text: string(row.text, `segments[${index}].text`, limits.maxTextChars),
    ...(span.repaired ? { useSegmentText: true } : {}),
    ...confidenceField(row.confidence, `segments[${index}].confidence`, limits),
  };
}

/** Partial word timings cannot account for all text in the union, so the merged segment keeps its own text. */
function unionSegments(previous: ProviderSegment, segment: ProviderSegment, textLabel: string, maxTextChars: number): ProviderSegment {
  return {
    startSeconds: Math.min(previous.startSeconds, segment.startSeconds),
    endSeconds: Math.max(previous.endSeconds, segment.endSeconds),
    text: string(`${previous.text} ${segment.text}`, textLabel, maxTextChars),
    useSegmentText: true,
    ...(previous.confidence === undefined && segment.confidence === undefined ? {} : { confidence: Math.min(previous.confidence ?? 1, segment.confidence ?? 1) }),
  };
}

function parseWords(value: unknown, limits: ParseLimits): ProviderWord[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > limits.maxWords) throw providerSchemaError("provider words are invalid", "words", "bounded array", value);
  return value.flatMap((item, index) => {
    const row = object(item, `words[${index}]`);
    const span = timing(row, `words[${index}]`, limits);
    const word = string(row.word, `words[${index}].word`, limits.maxTextChars);
    const confidence = confidenceField(row.confidence, `words[${index}].confidence`, limits);
    // An inverted word has no trustworthy time, so its timing is dropped. Its segment then no longer
    // spells out from timed words and keeps its own text, so the word itself is not lost.
    if (!span) return [];
    if (word.trim() === "") {
      limits.onTimingRepair?.({ fieldPath: `words[${index}].word`, reason: "empty_word", startSeconds: span.startSeconds, endSeconds: span.endSeconds });
      return [];
    }
    return [{ startSeconds: span.startSeconds, endSeconds: span.endSeconds, word, ...confidence }];
  });
}

export function parseProviderResult(value: unknown, options: ParseLimits & { provider: ProviderResult["provider"]; model: string; versionContract: string; executionIdentity?: string }): ProviderResult {
  const row = object(value, "$");
  const text = string(row.text, "text", options.maxTextChars);
  const segments = parseSegments(row.segments, options);
  const words = parseWords(row.words, options);
  if (segments.length === 0 && (text.trim().length > 0 || (words?.length ?? 0) > 0)) {
    throw providerSchemaError("provider content requires segment timings", "segments", "nonempty array when transcript content is present", row.segments);
  }
  const durationSeconds = row.duration === undefined || row.duration === null ? undefined : seconds(row.duration, "duration", options);
  const language = optionalString(row.language, "language", 64);
  const providerIdentity = parseIdentity(row);
  return {
    text,
    ...(language === undefined ? {} : { language }),
    ...(durationSeconds === undefined ? {} : { durationMs: Math.round(durationSeconds * 1_000) }),
    segments,
    ...(words === undefined ? {} : { words }),
    provider: options.provider,
    model: options.model,
    versionContract: options.versionContract,
    ...(options.executionIdentity === undefined ? {} : { executionIdentity: options.executionIdentity }),
    ...(providerIdentity === undefined ? {} : { providerIdentity }),
    quality: qualityOf(segments, words),
  };
}

function qualityOf(segments: readonly ProviderSegment[], words: readonly ProviderWord[] | undefined): NonNullable<ProviderResult["quality"]> {
  const confidences = segments.flatMap((segment) => segment.confidence ?? []);
  return {
    ...(confidences.length === 0 ? {} : { meanConfidence: confidences.reduce((sum, value) => sum + value, 0) / confidences.length }),
    segmentCount: segments.length,
    wordCount: words?.length || segments.reduce((count, segment) => count + (segment.text.trim().match(/\S+/gu)?.length ?? 0), 0),
  };
}

function identityString(value: unknown, field: string, message: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw providerSchemaError(message, field, "string", value);
  return value;
}

function parseIdentity(row: Record<string, unknown>): ProviderResult["providerIdentity"] {
  const requestIdField = row.request_id != null ? "request_id" : "requestId";
  const requestId = identityString(row[requestIdField], requestIdField, "provider request identity is invalid");
  const model = identityString(row.model, "model", "provider model identity is invalid");
  if (requestId === undefined && model === undefined) return undefined;
  return {
    ...(requestId === undefined ? {} : { requestId }),
    ...(model === undefined ? {} : { model }),
  };
}
