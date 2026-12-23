import { apiUrls } from "@q9labsai/chalk-client/effect";
import { Schema } from "effect";

/** What one viewer can choose to read. The label is in the language itself, so its reader finds it. */
export const captionLanguages = [
  { code: "original", label: "As spoken" },
  { code: "en", label: "English" },
  { code: "ur", label: "اردو (Urdu)" },
  { code: "ar", label: "العربية (Arabic)" },
] as const;
export type CaptionLanguage = (typeof captionLanguages)[number]["code"];

const captionLineSchema = Schema.Struct({ id: Schema.String, participant_id: Schema.String, text: Schema.String, final: Schema.Boolean });
const captionUpdateSchema = Schema.fromJsonString(Schema.Struct({ lines: Schema.optional(Schema.Array(captionLineSchema)), unavailable: Schema.optional(Schema.Boolean) }));
const decodeUpdate = Schema.decodeUnknownSync(captionUpdateSchema);
type CaptionUpdate = typeof captionUpdateSchema.Type;

export type CaptionLine = { readonly id: string; readonly participantId: string; readonly text: string; readonly changedAt: number };
export type Captions = { readonly lines: readonly CaptionLine[]; readonly unavailable: boolean };
export const noCaptions: Captions = { lines: [], unavailable: false };

const shownLines = 3;
const shownMilliseconds = 7000;

/** Replaces the phrases that grew, adds the new ones, and keeps the last few. */
export function readCaptions(captions: Captions, update: CaptionUpdate, now: number): Captions {
  const incoming = update.lines ?? [];
  const lines = captions.lines.map((shown) => {
    const newer = incoming.find((line) => line.id === shown.id && line.participant_id === shown.participantId);
    return newer ? { ...shown, text: newer.text, changedAt: now } : shown;
  });
  for (const line of incoming) {
    if (lines.some((shown) => shown.id === line.id && shown.participantId === line.participant_id)) continue;
    lines.push({ id: line.id, participantId: line.participant_id, text: line.text, changedAt: now });
  }
  return { lines: lines.slice(-shownLines), unavailable: update.unavailable ?? false };
}

/** Clears a phrase some seconds after its last word. */
export function clearOldCaptions(captions: Captions, now: number): Captions {
  const lines = captions.lines.filter((line) => now - line.changedAt < shownMilliseconds);
  return lines.length === captions.lines.length ? captions : { ...captions, lines };
}

/** Reads one caption stream until the server ends it. Server-sent events come through fetch, because EventSource cannot send the media credential. */
async function readStream(response: Response, onUpdate: (update: CaptionUpdate) => void): Promise<void> {
  if (!response.ok || !response.body) throw new Error(`Live captions answered ${response.status}`);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let received = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    const events = (received + value).split("\n\n");
    received = events.pop() ?? "";
    for (const event of events) if (event.startsWith("data: ")) onUpdate(decodeUpdate(event.slice("data: ".length)));
  }
}

const retryMilliseconds = 2000;

/** Follows the captions until `signal` aborts. The server ends each stream after a while, so the next one carries a fresh credential. */
export async function followCaptions({
  apiBaseUrl,
  language,
  mediaProof,
  signal,
  onUpdate,
}: {
  readonly apiBaseUrl: string;
  readonly language: CaptionLanguage;
  readonly mediaProof: () => string;
  readonly signal: AbortSignal;
  readonly onUpdate: (update: CaptionUpdate) => void;
}): Promise<void> {
  while (!signal.aborted) {
    try {
      const response = await fetch(`${apiUrls.route(apiBaseUrl, "live-captions")}?language=${language}`, { headers: { Authorization: `Bearer ${mediaProof()}` }, signal });
      await readStream(response, onUpdate);
    } catch {
      if (signal.aborted) return;
      onUpdate({ unavailable: true });
      await new Promise((resolve) => setTimeout(resolve, retryMilliseconds));
    }
  }
}
