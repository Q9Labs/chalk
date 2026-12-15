import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { engineLaunch, engineType } from "./browser-engines.mjs";
import { screenGreenPixel } from "./recording-evidence.mjs";
import { proofScreenShare, requireFakeDisplay } from "./screen-share.mjs";

test("requireFakeDisplay accepts only the whole screen", () => {
  assert.doesNotThrow(() => requireFakeDisplay({ surface: "monitor", label: "screen:0:0" }));
  assert.throws(() => requireFakeDisplay({ surface: "browser", label: "web-contents-media-stream://4:8" }), /shared a browser surface \(web-contents-media-stream:\/\/4:8\), not Chromium's fake display/);
  assert.throws(() => requireFakeDisplay({ surface: "window", label: null }), /shared a window surface \(no label\)/);
  assert.throws(() => requireFakeDisplay(null), /shared an unknown surface/);
});

// A proof browser shares what Chromium's fake picker gives the client's own constraints. Asked for a tab (the client's
// default), it gives the guest's own page, which the Recording evidence cannot see as a shared screen.
const chromium = (() => {
  const bundled = engineType("chromium").executablePath();
  return [bundled, "/usr/bin/chromium", "/usr/bin/google-chrome"].find((path) => path && existsSync(path));
})();

async function clientConstraints() {
  const { build } = createRequire(new URL("../../sdks/typescript/client/package.json", import.meta.url))("esbuild");
  const devices = fileURLToPath(new URL("../../sdks/typescript/client/src/connection/media-devices.ts", import.meta.url));
  const result = await build({
    stdin: { contents: `export { displayMediaConstraints, screenShareCapture } from ${JSON.stringify(devices)};`, resolveDir: process.cwd(), loader: "ts" },
    bundle: true,
    format: "iife",
    globalName: "proofDevices",
    write: false,
  });
  return result.outputFiles[0].text;
}

test("the proof's share gets Chromium's fake display, and the client's default tab request does not", { skip: chromium ? false : "no Chromium installed" }, async () => {
  const browser = await engineType("chromium").launch({ ...engineLaunch("chromium"), executablePath: chromium, headless: true });
  try {
    const page = await browser.newPage();
    await page.route("https://share.proof.test/**", (route) => route.fulfill({ contentType: "text/html", body: "<body style='background:white'>guest</body>" }));
    await page.goto("https://share.proof.test/");
    await page.addScriptTag({ content: await clientConstraints() });
    const share = (options) =>
      page.evaluate(async (options) => {
        const stream = await navigator.mediaDevices.getDisplayMedia(window.proofDevices.displayMediaConstraints(options));
        const track = stream.getVideoTracks()[0];
        const video = Object.assign(document.createElement("video"), { srcObject: stream, muted: true });
        await video.play();
        await new Promise((done) => setTimeout(done, 500));
        const canvas = Object.assign(document.createElement("canvas"), { width: 64, height: 36 });
        const paint = canvas.getContext("2d");
        paint.drawImage(video, 0, 0, canvas.width, canvas.height);
        const pixels = [...paint.getImageData(0, 0, canvas.width, canvas.height).data];
        const capture = window.proofDevices.screenShareCapture(track);
        stream.getTracks().forEach((each) => each.stop());
        return { capture, pixels };
      }, options);
    const green = ({ pixels }) => {
      let match = 0;
      for (let index = 0; index < pixels.length; index += 4) if (screenGreenPixel(pixels[index], pixels[index + 1], pixels[index + 2])) match++;
      return match / (pixels.length / 4);
    };

    const proof = await share(proofScreenShare);
    requireFakeDisplay(proof.capture);
    assert.ok(green(proof) > 0.9, `the fake display was only ${Math.round(green(proof) * 100)}% green`);

    const tab = await share({});
    assert.equal(tab.capture.surface, "browser");
    assert.throws(() => requireFakeDisplay(tab.capture));
    assert.ok(green(tab) < 0.05, `the tab share was ${Math.round(green(tab) * 100)}% green`);
  } finally {
    await browser.close();
  }
});
