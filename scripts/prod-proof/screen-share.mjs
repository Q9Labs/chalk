// Every proof shares Chromium's fake display, the dark green picture --use-fake-device-for-media-stream paints (see
// screenGreenPixel in recording-evidence.mjs), because the Recording evidence and the receive checks read that picture.
// With no surface the client asks the picker for a browser tab, and --use-fake-ui-for-media-stream answers a tab request
// with the guest's own tab, so a proof asks for the whole screen and checks that it got it.
import { waitFor } from "./runtime.mjs";

export const proofScreenShare = Object.freeze({ surface: "monitor" });

/** Fails unless a guest's screen share is the fake display, so a proof stops at the share instead of at the Recording. */
export function requireFakeDisplay(capture) {
  if (capture?.surface === "monitor") return;
  const what = capture?.surface ? `a ${capture.surface} surface (${capture.label ?? "no label"})` : "an unknown surface";
  throw new Error(`The proof guest shared ${what}, not Chromium's fake display; share with ${JSON.stringify(proofScreenShare)}`);
}

/** Starts the page's screen share on the fake display and waits until the client reports it enabled. */
export async function startProofScreenShare(page) {
  await page.evaluate((options) => window.proofClient.media.setScreenShareEnabled(true, options), proofScreenShare);
  await waitFor("screen share enabled", () => page.evaluate(() => window.proofClient.getSnapshot().media.screenShare.state === "enabled"));
  requireFakeDisplay(await page.evaluate(() => window.proofClient.getSnapshot().media.screenShare.capture ?? null));
}
