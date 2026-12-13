import { afterEach, expect, test, vi } from "vitest";
import { createDefaultConnectionDependencies } from "./production";

afterEach(() => vi.unstubAllGlobals());

test.each([false, true])("only exposes whiteboard upload when the API reports availability=%s", async (available) => {
  vi.stubGlobal("fetch", async () => Response.json({ available }));
  const dependencies = createDefaultConnectionDependencies({ apiBaseURL: "https://api.test", syncURL: "wss://sync.test" });
  const filesChanged = Promise.withResolvers<void>();
  const board = dependencies.createWhiteboardClient?.({ token: async () => "sync-token", onSummary: () => {}, onFilesChanged: filesChanged.resolve });
  expect(board?.files.getDownloadUrl).toBeTypeOf("function");
  expect(board?.files.uploadFile).toBeUndefined();
  await filesChanged.promise;
  expect(typeof board?.files?.uploadFile === "function").toBe(available);
});

const seat = { subject: { tenantId: "t", spaceId: "s", episodeId: "e", participantId: "p", participantGeneration: 1 }, media: { token: "media-token" }, telemetry: { token: "telemetry-token" } } as never;

test.each([
  [{ status: "active", seat_lapsed: true }, 200, true],
  [{ status: "active", seat_lapsed: false }, 200, false],
  [{ status: "ended", seat_lapsed: true }, 200, false],
  [{ status: "active" }, 200, false], // an API that predates the field
  [{ error: { code: "unauthenticated" } }, 401, false],
])("reads a seat as lapsed only when the API says so about a running Episode: %j %i", async (body, status, lapsed) => {
  // An API that answers only the participant's own status read, with the telemetry token.
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const own = String(url).includes("/participants/p/episode-status") && new Headers(init?.headers).get("Authorization") === "Bearer telemetry-token";
    return own ? Response.json(body, { status }) : new Response(null, { status: 404 });
  };
  vi.stubGlobal("fetch", fetch);
  const dependencies = createDefaultConnectionDependencies({ apiBaseURL: "https://api.test", syncURL: "wss://sync.test" });
  await expect(dependencies.getSeatLapsed?.(seat, new AbortController().signal)).resolves.toBe(lapsed);
});
