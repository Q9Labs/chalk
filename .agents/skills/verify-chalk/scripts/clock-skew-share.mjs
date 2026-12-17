#!/usr/bin/env node
// A sharer whose device clock runs behind the server's must stay in the call past the five-minute access lifetime:
// the SDK renews access before the server's expiry, and the viewer keeps the live share.
//
//   node .agents/skills/verify-chalk/scripts/clock-skew-share.mjs <run-id> [--web <origin>] [--behind-seconds N] [--hold-minutes N]
//
// Once the call is live, the sharer's page sees `Date` run --behind-seconds slow (default 281, as a teacher's Windows clock
// did in production); its monotonic clock and the servers' clocks are untouched. --behind-seconds 0 is the control.
// The clock goes slow after the join because a public-invite join on the dev web app fails at Sync entry with a
// clock this slow, a separate failure this journey does not cover.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runJourney } from "./journey.mjs";

const option = (name, fallback) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const behindMs = Number(option("--behind-seconds", "281")) * 1000;
const holdMs = Number(option("--hold-minutes", "11")) * 60_000;

// Runs in the page before the app: lets the journey set the wall clock back, as on a device whose clock is slow.
const slowClock = () => {
  const RealDate = Date;
  let shift = 0;
  class SlowDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(RealDate.now() + shift);
      else super(...args);
    }
    static now() {
      return RealDate.now() + shift;
    }
  }
  globalThis.Date = SlowDate;
  window.__setClockBehind = (ms) => {
    shift = -ms;
  };
};

// Runs in the page: the shared screen's tile as a viewer sees it.
const shareTile = () => {
  const video = document.querySelector('[aria-label="Screen share tile for Sharer"]')?.closest('[data-part="stage-tile"]')?.querySelector("video");
  return { tile: Boolean(video), currentTime: video?.currentTime ?? 0 };
};

await runJourney(`clock-skew-share-${behindMs / 1000}s`, async ({ step, person, startCall, joinByLink, control, shot, out }) => {
  const sharer = await person("Sharer", 1, { engine: "chromium", display: true, permission: "granted", record: false, initScript: slowClock });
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

  await step("Sharer shares the screen and the viewer sees it live", async () => {
    await control(sharer, "Share screen");
    await viewer.page.waitForFunction(
      () => {
        const video = document.querySelector('[aria-label="Screen share tile for Sharer"]')?.closest('[data-part="stage-tile"]')?.querySelector("video");
        return Boolean(video && video.videoWidth > 0 && video.currentTime > 0);
      },
      undefined,
      { timeout: 60_000 },
    );
  });

  await step(`Sharer's clock runs ${behindMs / 1000} s behind`, async () => {
    await sharer.page.evaluate((ms) => window.__setClockBehind(ms), behindMs);
    const skew = await sharer.page.evaluate(() => Date.now()).then((pageNow) => Date.now() - pageNow);
    if (Math.abs(skew - behindMs) > 5_000) throw new Error(`the sharer's page clock is ${skew} ms behind, not ${behindMs}`);
  });

  const samples = [];
  try {
    await step(`The sharer stays in the call for ${holdMs / 60_000} minutes`, async () => {
      let last = await viewer.page.evaluate(shareTile);
      while (Date.now() - started < holdMs) {
        await delay(30_000);
        const now = await viewer.page.evaluate(shareTile);
        const sharerTile = await viewer.page.getByRole("button", { name: "Video tile for Sharer", exact: true }).count();
        samples.push({ s: at(), sharerTile, ...now, advancing: now.currentTime > last.currentTime });
        last = now;
      }
      const lost = samples.filter((sample) => !sample.sharerTile || !sample.advancing);
      const refreshed = events.filter((event) => event.type === "access_refreshed").length;
      const refused = events.filter((event) => event.type === "media_http_error" || event.type === "http_401").length;
      if (lost.length || refused || refreshed < 2) throw new Error(`${refreshed} access renewals, ${refused} refused media requests, lost the share at ${lost.map((sample) => `${sample.s}s`).join(", ") || "never"}`);
      return { refreshed, samples: samples.length };
    });
  } finally {
    await writeFile(join(out, "clock-skew-share.json"), `${JSON.stringify({ behindMs, holdMs, events, samples }, null, 2)}\n`);
  }
  await shot(viewer, "after-hold");
});
