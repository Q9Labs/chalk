import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, firefox, webkit, type Browser, type BrowserType, type Page } from "playwright";
import { build, preview, type PreviewServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sourceAliases } from "../../vite.aliases";
import { speech, speechInFan, wav } from "../../../../sdks/typescript/client/src/media/noise-suppression/signals.test.helpers";
import type { CallMeasurement, Measurement, ProofInput } from "./noise-suppression-fixture";

/**
 * GTCRN in real browsers, against a production build of the app's own noise suppression entry, so the
 * worklet and model are the hashed assets the app ships. Chromium plays a WAV file as its microphone, so
 * its browser gain control and suppressor take part. Every engine also gets the same WAV as a page-made
 * microphone. Chromium always runs. Set NOISE_SUPPRESSION_BROWSERS=chromium,firefox,webkit for the others.
 */
const root = fileURLToPath(new URL("../..", import.meta.url));
const engines = (process.env.NOISE_SUPPRESSION_BROWSERS ?? "chromium").split(",").map((name) => name.trim());
/** The WAV loops every SECONDS; a measurement covers two loops exactly. */
const SECONDS = 2;

let directory: string;
let server: PreviewServer;
let origin: string;
const report: Record<string, unknown> = {};

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "chalk-noise-suppression-"));
  const outDir = join(directory, "site");
  // The app's own aliases and Vite's default worker build, as `vite.config.ts` uses: no app plugin touches this entry.
  await build({
    root,
    configFile: false,
    logLevel: "warn",
    resolve: { alias: sourceAliases },
    build: { outDir, emptyOutDir: true, rolldownOptions: { input: join(root, "noise-suppression-proof.html") } },
  });
  const { noise, noisy } = speechInFan(SECONDS, 5);
  await writeFile(join(outDir, "fan.wav"), wav(noise));
  await writeFile(join(outDir, "speech-fan.wav"), wav(noisy));
  // The web proof's fake microphone is `speech(2)` (scripts/web-proof/media.mjs). A steady sine is what its tone used to be.
  await writeFile(join(outDir, "proof-voice.wav"), wav(speech(2)));
  await writeFile(join(outDir, "proof-tone.wav"), wav(Float32Array.from({ length: 96_000 }, (_, i) => 0.15 * Math.sin((2 * Math.PI * 440 * i) / 48_000))));
  server = await preview({ root, configFile: false, logLevel: "warn", build: { outDir }, preview: { host: "127.0.0.1", port: 0, strictPort: false } });
  origin = server.resolvedUrls?.local[0]?.replace(/\/$/, "") ?? "";
  expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
}, 120_000);

afterAll(async () => {
  console.log(`Noise suppression measurements\n${JSON.stringify(report, null, 2)}`);
  await server?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function open(browser: Browser, blockModel = false): Promise<{ page: Page; errors: string[] }> {
  const context = await browser.newContext({ permissions: browser.browserType() === firefox ? [] : ["microphone"] });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  if (blockModel) await page.route("**/*.wasm", (route) => route.abort());
  await page.goto(`${origin}/noise-suppression-proof.html`);
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  return { page, errors };
}

const measure = (page: Page, options: ProofInput & { readonly suppression: boolean }) => page.evaluate((options) => window.noiseSuppressionProof.measure(options), { warmupSeconds: 2, seconds: 2 * SECONDS, ...options });
const db = (ratio: number) => Math.round(20 * Math.log10(ratio) * 10) / 10;
const summary = (measurement: Measurement) => ({
  engine: measurement.state.engine,
  processed: measurement.processed,
  settings: measurement.settings,
  raw: measurement.raw,
  output: measurement.output,
  gainDb: db(measurement.output.rms / measurement.raw.rms),
  outputSeries: measurement.outputSeries.map((value) => Math.round(value * 10_000) / 10_000),
});

/** Healthy GTCRN output: the model ran on the processed track, and nothing clipped. */
function expectNeural(measurement: Measurement) {
  expect(measurement.state.engine).toBe("gtcrn");
  expect(measurement.processed).toBe(true);
  expect(measurement.output.peak).toBeLessThan(0.95);
  expect(measurement.output.clipped).toBe(0);
  // Audio flows in every half second of the window.
  for (const point of measurement.outputSeries) expect(point).toBeGreaterThan(0);
}

/** A call keeps arriving: after the first second, no 100 ms block is silent for more than three blocks in a row, the switch included. */
function expectContinuous(call: CallMeasurement, floor: number) {
  let silentRun = 0;
  let longest = 0;
  for (const value of call.received.slice(10)) {
    silentRun = value < floor ? silentRun + 1 : 0;
    longest = Math.max(longest, silentRun);
  }
  expect(longest).toBeLessThanOrEqual(3);
  expect(call.firstTrackEnded).toBe(true);
}

const launchers: Record<string, BrowserType> = { chromium, firefox, webkit };

function launch(name: string, wavFile?: string): Promise<Browser> {
  const type = launchers[name];
  if (!type) throw new Error(`Unknown browser ${name}`);
  if (name === "chromium")
    return chromium.launch({
      args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required", ...(wavFile ? [`--use-file-for-fake-audio-capture=${wavFile}`] : [])],
    });
  if (name === "firefox") return firefox.launch({ firefoxUserPrefs: { "media.navigator.streams.fake": true, "media.navigator.permission.disabled": true, "media.autoplay.default": 0 } });
  return webkit.launch();
}

// Builds and serves with a child process group only on POSIX, like the camera proof.
describe.skipIf(process.platform === "win32")("GTCRN noise suppression in a real browser", () => {
  it("Chromium: fan noise drops 20 dB or more with the browser's gain control on or off, and speech in fan neither clips nor grows", async () => {
    const results: Record<string, ReturnType<typeof summary>> = {};
    report.chromiumDevice = results;
    for (const [name, file] of [
      ["fan", "fan.wav"],
      ["speech+fan", "speech-fan.wav"],
    ] as const) {
      const browser = await launch("chromium", join(directory, "site", file));
      try {
        const { page, errors } = await open(browser);
        for (const agc of [true, false]) {
          const audio = agc ? undefined : { autoGainControl: false };
          const on = await measure(page, { input: "device", suppression: true, audio });
          const off = await measure(page, { input: "device", suppression: false, audio });
          results[`${name} agc=${agc} on`] = summary(on);
          results[`${name} agc=${agc} off`] = summary(off);
          expectNeural(on);
          // GTCRN replaces the browser's suppressor rather than running behind it, and the gain control stays as asked.
          expect(on.settings).toEqual({ noiseSuppression: false, autoGainControl: agc, echoCancellation: true });
          expect(off.state.engine).toBe("off");
          expect(off.processed).toBe(false);
          // Both hear the same raw microphone, so the gain control treats them alike.
          expect(Math.abs(db(on.raw.rms / off.raw.rms))).toBeLessThan(1.5);
          if (name === "fan") expect(db(on.output.rms / on.raw.rms)).toBeLessThan(-20);
          else {
            // The model never makes speech in fan louder than the microphone gave it, or than suppression off.
            expect(on.output.rms).toBeLessThan(on.raw.rms);
            expect(on.output.rms).toBeLessThan(off.output.rms);
            expect(db(on.output.rms / on.raw.rms)).toBeGreaterThan(-8);
          }
        }
        expect(errors).toEqual([]);
      } finally {
        await browser.close();
      }
    }
  }, 180_000);

  it("Chromium: the web proof's voice reaches the listener's agreement threshold through GTCRN, and a steady tone does not", async () => {
    const browser = await launch("chromium");
    try {
      const { page, errors } = await open(browser);
      // scripts/web-proof/agreement.mjs calls a microphone audible above this mean-square energy.
      const AUDIBLE = 0.00001;
      const energy = async (wavUrl: string) => {
        const measurement = await measure(page, { input: "synthetic", wavUrl, suppression: true });
        expectNeural(measurement);
        return measurement.output.rms ** 2;
      };
      expect(await energy("/proof-voice.wav")).toBeGreaterThan(AUDIBLE);
      expect(await energy("/proof-tone.wav")).toBeLessThan(AUDIBLE);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 120_000);

  it("Chromium: a blocked model keeps the raw microphone with the browser's suppressor on, and audio still flows", async () => {
    const browser = await launch("chromium", join(directory, "site", "speech-fan.wav"));
    try {
      const { page } = await open(browser, true);
      const blocked = await measure(page, { input: "device", suppression: true });
      report.chromiumBlockedModel = summary(blocked);
      expect(blocked.state.engine).toBe("browser_dsp");
      expect(blocked.processed).toBe(false);
      expect(blocked.settings.noiseSuppression).toBe(true);
      expect(blocked.output.rms).toBeGreaterThan(0.01);
    } finally {
      await browser.close();
    }
  }, 120_000);

  it("Chromium: when the device drops to the low tier mid-call, the browser's suppressor takes over under the same sent track", async () => {
    const browser = await launch("chromium", join(directory, "site", "fan.wav"));
    try {
      const { page, errors } = await open(browser);
      const result = await page.evaluate(() => window.noiseSuppressionProof.downgrade({ input: "device", seconds: 3 }));
      report.chromiumDowngrade = { ...result, output: result.output.map((value) => Math.round(value * 10_000) / 10_000) };
      expect(result.before).toMatchObject({ engine: "gtcrn" });
      expect(result.after).toMatchObject({ engine: "browser_dsp", tier: "low" });
      expect(result.settingsBefore.noiseSuppression).toBe(false);
      expect(result.settingsAfter.noiseSuppression).toBe(true);
      expect(result.sameTrack).toBe(true);
      // The sent track carries the browser-suppressed fan after the swap, with no gap.
      for (const value of result.output.slice(10)) expect(value).toBeGreaterThan(0);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 120_000);

  it("Chromium: a two-peer call keeps receiving audio from GTCRN, through a microphone switch", async () => {
    const browser = await launch("chromium", join(directory, "site", "speech-fan.wav"));
    try {
      const { page, errors } = await open(browser);
      const devices = await page.evaluate(() => window.noiseSuppressionProof.devices());
      const [first, second] = devices.filter((device) => device.deviceId !== "default");
      expect(second, JSON.stringify(devices)).toBeDefined();
      const call = await page.evaluate(({ first, second }) => window.noiseSuppressionProof.call({ input: "device", audio: { deviceId: { exact: first } }, secondInput: { input: "device", audio: { deviceId: { exact: second } } }, secondsPerMicrophone: 4 }), {
        first: first!.deviceId,
        second: second!.deviceId,
      });
      report.chromiumCall = { ...call, received: call.received.map((value) => Math.round(value * 10_000) / 10_000) };
      expect(call.engines).toEqual(["gtcrn", "gtcrn"]);
      expect(call.settings.map((settings) => JSON.parse(settings).deviceId)).toEqual([first!.deviceId, second!.deviceId]);
      expectContinuous(call, 0.002);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 120_000);

  for (const name of engines) {
    it(`${name}: the same WAV as a page-made microphone runs GTCRN or falls back with audio flowing, and a call survives a microphone switch`, async () => {
      const browser = await launch(name);
      try {
        const { page, errors } = await open(browser);
        // Firefox on a Linux machine with no sound server never starts an AudioContext. There is no audio clock to measure
        // against, so what is left to prove is the fallback: the raw microphone, live, under the browser's suppressor.
        if ((await page.evaluate(() => window.noiseSuppressionProof.audioState())) !== "running") {
          const fallback = await page.evaluate(() => window.noiseSuppressionProof.fallback());
          report[name] = { fallback };
          expect(fallback).toMatchObject({ engine: "browser_dsp", processed: false, live: true });
          expect(errors).toEqual([]);
          return;
        }
        const results: Record<string, unknown> = {};
        for (const file of ["fan.wav", "speech-fan.wav"]) {
          const on = await measure(page, { input: "synthetic", wavUrl: `/${file}`, suppression: true });
          results[file] = summary(on);
          expect(on.output.peak).toBeLessThan(0.95);
          expect(on.output.clipped).toBe(0);
          if (on.state.engine === "gtcrn") {
            expectNeural(on);
            if (file === "fan.wav") expect(db(on.output.rms / on.raw.rms)).toBeLessThan(-20);
            else expect(on.output.rms).toBeLessThan(on.raw.rms);
          } else {
            expect(on.state.engine).toBe("browser_dsp");
            expect(on.output.rms).toBeGreaterThan(0.01);
          }
        }
        // The browser's own microphone through the same boundary.
        const device = await measure(page, { input: "device", suppression: true });
        results.device = summary(device);
        expect(device.output.peak).toBeLessThan(0.95);
        for (const point of device.outputSeries) expect(point).toBeGreaterThan(0);
        const call = await page.evaluate(() => window.noiseSuppressionProof.call({ input: "synthetic", wavUrl: "/speech-fan.wav", secondInput: { input: "synthetic", wavUrl: "/speech-fan.wav" }, secondsPerMicrophone: 4 }));
        results.call = { ...call, received: call.received.map((value) => Math.round(value * 10_000) / 10_000) };
        expectContinuous(call, 0.002);
        report[name] = results;
        expect(errors).toEqual([]);
      } finally {
        await browser.close();
      }
    }, 150_000);
  }
});
