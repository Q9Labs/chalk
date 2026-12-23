import { afterEach, expect, it, vi } from "vitest";
import { clearOldCaptions, followCaptions, noCaptions, readCaptions } from "./live-captions";

afterEach(() => vi.unstubAllGlobals());

const line = (id: string, text: string, participant = "teacher") => ({ id, participant_id: participant, text, final: false });

it("replaces a growing phrase in place, keeps the last three and clears each after a pause", () => {
  let captions = readCaptions(noCaptions, { lines: [line("1", "Open"), line("1", "Yes", "student")] }, 0);
  captions = readCaptions(captions, { lines: [line("1", "Open your books")] }, 1000);
  expect(captions.lines.map(({ participantId, text }) => [participantId, text])).toEqual([
    ["teacher", "Open your books"],
    ["student", "Yes"],
  ]);
  captions = readCaptions(captions, { lines: [line("2", "Page four"), line("3", "Read it")] }, 2000);
  expect(captions.lines.map(({ text }) => text)).toEqual(["Yes", "Page four", "Read it"]);
  expect(clearOldCaptions(captions, 7000).lines.map(({ text }) => text)).toEqual(["Page four", "Read it"]);
  expect(clearOldCaptions(captions, 9000).lines).toEqual([]);
});

it("says when captions are unavailable until the next words arrive", () => {
  const refused = readCaptions(noCaptions, { unavailable: true }, 0);
  expect(refused.unavailable).toBe(true);
  expect(readCaptions(refused, { lines: [line("1", "Back")] }, 1).unavailable).toBe(false);
});

it("reads captions split across network chunks, and opens the next stream with the newest credential", async () => {
  const body = new TextEncoder().encode(`: open\n\ndata: ${JSON.stringify({ episode_id: "e", lines: [{ ...line("1", "صبح بخیر"), language: "ur" }] })}\n\n`);
  const middle = body.length - 20;
  const requests: [string, string | null][] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    requests.push([url, new Headers(init.headers).get("Authorization")]);
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(body.slice(0, middle));
          controller.enqueue(body.slice(middle));
          controller.close();
        },
      }),
    );
  });
  const ended = new AbortController();
  const heard: string[] = [];
  let proof = 0;
  await followCaptions({
    apiBaseUrl: "https://api.chalk.test/",
    language: "ur",
    mediaProof: () => `proof-${++proof}`,
    signal: ended.signal,
    onUpdate: (update) => {
      heard.push(...(update.lines ?? []).map(({ text }) => text));
      if (heard.length === 2) ended.abort();
    },
  });
  expect(heard).toEqual(["صبح بخیر", "صبح بخیر"]);
  expect(requests).toEqual([
    ["https://api.chalk.test/v1/live-captions?language=ur", "Bearer proof-1"],
    ["https://api.chalk.test/v1/live-captions?language=ur", "Bearer proof-2"],
  ]);
});
