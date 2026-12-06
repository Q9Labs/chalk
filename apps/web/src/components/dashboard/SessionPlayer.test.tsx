/* @vitest-environment jsdom */
/// <reference types="vitest/jsdom" />

import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RecordingDTO } from "../../lib/dashboard/contracts";
import { Player } from "./SessionPlayer";

const ids = { spaceId: "22222222-2222-4222-8222-222222222222", episodeId: "33333333-3333-4333-8333-333333333333" };
const recording: RecordingDTO = {
  id: "44444444-4444-4444-8444-444444444444",
  status: "completed",
  sourceStatus: "available",
  sourceExpiresAt: null,
  exportStatus: "ready",
  exportRetryable: false,
  failureMessage: null,
  transcriptionStatus: "none",
  transcriptionExpiresAt: null,
  createdAt: "2026-03-01T12:00:00Z",
};

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

function Harness() {
  const seekRef = useRef<(seconds: number) => void>(() => {});
  const [, setTime] = useState(0);
  return <Player ids={ids} recording={recording} onTime={setTime} seekRef={seekRef} />;
}

let view: ReturnType<typeof createRoot> | undefined;
beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(async () => {
  await act(async () => view?.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("mints the playback URL once while playback time re-renders the player", async () => {
  let mints = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/auth/session") return json({ csrfToken: "csrf", profile: { id: "p1", name: "Alex" } });
    if (url === "/dashboard-api/past-session" && init?.method === "POST") {
      const action = JSON.parse(String(init.body));
      if (action.action === "recording-url") {
        mints += 1;
        return json({ url: "https://objects.example/video.mp4", expiresAt: "2026-03-01T12:05:00Z", method: "GET", headers: {} });
      }
      return json({ ok: true });
    }
    return json({ error: { code: "not_found" } });
  });
  const host = document.body.appendChild(document.createElement("div"));
  view = createRoot(host);
  await act(async () => view?.render(<Harness />));
  await act(async () => vi.waitFor(() => expect(host.querySelector("video")?.getAttribute("src")).toContain("video.mp4")));
  expect(mints).toBe(1);

  const video = host.querySelector("video");
  if (!video) throw new Error("video is missing");
  for (const time of [1, 2, 3, 4]) {
    Object.defineProperty(video, "currentTime", { value: time, configurable: true });
    await act(async () => video.dispatchEvent(new Event("timeupdate")));
  }
  expect(mints).toBe(1);
});
