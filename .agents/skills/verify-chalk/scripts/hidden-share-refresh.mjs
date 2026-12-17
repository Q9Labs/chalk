#!/usr/bin/env node
// A sharer whose tab goes to the background right after starting a screen share must stay in the call past the
// five-minute access lifetime: the SDK renews access while the page is hidden, and viewers keep the live share.
//
//   node .agents/skills/verify-chalk/scripts/hidden-share-refresh.mjs <run-id> [--web <origin>] [--share on|off] [--hold-minutes N]
//
// --share off is the control: the same hidden tab without a screen share. Headless Chromium keeps a background page
// visible, so the sharer's page is told it is hidden the way a browser does it (visibilityState plus visibilitychange).
// Its timers keep running, as they did for the teacher whose tab lost its access in production.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runJourney } from "./journey.mjs";

const option = (name, fallback) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const share = option("--share", "on") === "on";
// "simulate" tells the page it is hidden; "tab" brings another tab to the front in a headed browser (CHALK_JOURNEY_HEADED=1),
// so the call tab is really hidden: no rendering, background timer throttling, as a person switching away.
const hideBy = option("--hide", "simulate");
const holdMs = Number(option("--hold-minutes", "7")) * 60_000;

// Runs in the page before the app: lets the journey hide and show the page as a browser does.
const visibilityControl = () => {
  let hidden = false;
  Object.defineProperty(Document.prototype, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
  Object.defineProperty(Document.prototype, "hidden", { configurable: true, get: () => hidden });
  window.__setPageHidden = (value) => {
    hidden = value;
    document.dispatchEvent(new Event("visibilitychange"));
  };
};

// Runs in the page: the shared screen's tile as a viewer sees it.
const shareTile = () => {
  const video = document.querySelector('[aria-label="Screen share tile for Sharer"]')?.closest('[data-part="stage-tile"]')?.querySelector("video");
  return { tile: Boolean(video), currentTime: video?.currentTime ?? 0, frames: video?.getVideoPlaybackQuality?.().totalVideoFrames ?? 0 };
};

await runJourney(`hidden-share-refresh-${share ? "share" : "control"}`, async ({ step, person, startCall, joinByLink, control, shot, out }) => {
  const sharer = await person("Sharer", 1, { engine: "chromium", display: true, permission: "granted", record: false, ...(hideBy === "simulate" ? { initScript: visibilityControl } : {}) });
  const viewer = await person("Viewer", 2, { engine: "chromium", permission: "granted", record: false });
  const started = Date.now();
  const at = () => Math.round((Date.now() - started) / 1000);
  const events = [];
  // The SDK's own telemetry, as production reads it: every event type the sharer uploads, and every refused request.
  sharer.page.on("request", (request) => {
    if (!/\/telemetry$/.test(new URL(request.url()).pathname)) return;
    for (const match of (request.postData() ?? "").matchAll(/"type":"([a-z_]+)"/g)) if (match[1] !== "call_stats" && match[1] !== "audio_receive_summary") events.push({ s: at(), type: match[1] });
  });
  sharer.page.on("response", (response) => {
    if (response.status() >= 400 && !new URL(response.url()).pathname.startsWith("/auth/")) events.push({ s: at(), type: `http_${response.status()}`, path: new URL(response.url()).pathname });
  });

  await step("Sharer starts a call and a viewer joins", async () => {
    const call = await startCall(sharer);
    await joinByLink(viewer, call.link);
  });

  if (share) {
    await step("Sharer shares the screen and the viewer sees it live", async () => {
      await control(sharer, "Share screen");
      await viewer.page.waitForFunction(() => {
        const video = document.querySelector('[aria-label="Screen share tile for Sharer"]')?.closest('[data-part="stage-tile"]')?.querySelector("video");
        return Boolean(video && video.videoWidth > 0 && video.currentTime > 0);
      }, undefined, { timeout: 60_000 });
    });
  }

  await step("Sharer's tab goes to the background", async () => {
    await delay(2_000);
    if (hideBy === "tab") {
      const cover = await sharer.context.newPage();
      await cover.goto("about:blank");
      await cover.bringToFront();
      const state = await sharer.page.evaluate(() => document.visibilityState);
      if (state !== "hidden") throw new Error(`the call tab is ${state} behind another tab; run headed with CHALK_JOURNEY_HEADED=1`);
    } else await sharer.page.evaluate(() => window.__setPageHidden(true));
  });

  const samples = [];
  const evidence = () => writeFile(join(out, "hidden-share.json"), `${JSON.stringify({ share, holdMs, events, samples }, null, 2)}\n`);
  try {
    await holdHidden();
  } finally {
    await evidence();
  }
  await shot(viewer, "after-hold");

  async function holdHidden() {
  await step(`The sharer stays in the call for ${holdMs / 60_000} minutes while hidden`, async () => {
    let last = await viewer.page.evaluate(shareTile);
    while (Date.now() - started < holdMs + 60_000) {
      await delay(30_000);
      const now = await viewer.page.evaluate(shareTile);
      const sharerTile = await viewer.page.getByRole("button", { name: "Video tile for Sharer", exact: true }).count();
      samples.push({ s: at(), sharerTile, share: share ? { ...now, advancing: now.currentTime > last.currentTime } : undefined });
      last = now;
    }
    const lost = samples.filter((sample) => !sample.sharerTile || (share && !sample.share.advancing));
    const refreshed = events.filter((event) => event.type === "access_refreshed").length;
    const refused = events.filter((event) => event.type === "media_http_error" || event.type === "http_401").length;
    if (lost.length || refused || !refreshed) throw new Error(`while hidden: ${refreshed} access renewals, ${refused} refused media requests, lost the sharer at ${lost.map((sample) => `${sample.s}s`).join(", ") || "never"}`);
    return { refreshed, samples: samples.length };
  });
  }
});
