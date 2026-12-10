// The browser engines a proof guest can run in. Chromium fakes its camera and microphone from flags, Firefox from prefs, and
// Playwright's WebKit has mock capture devices of its own; the fixture swaps every captured track for its tone and canvas anyway.
// Each engine lets a call's sound play before a click, as a person who clicked Join would hear it.
import { createRequire } from "node:module";

const requireSDK = createRequire(new URL("../../sdks/typescript/client/package.json", import.meta.url));
const playwright = requireSDK("playwright");

export const ENGINES = ["chromium", "firefox", "webkit"];

/** The Playwright browser type for an engine name; an unknown name fails instead of quietly running Chromium. */
export function engineType(engine = "chromium") {
  if (!ENGINES.includes(engine)) throw new TypeError(`Unknown browser engine "${engine}"; pick one of ${ENGINES.join(", ")}`);
  return playwright[engine];
}

/** Launch options for a guest's browser. chromiumArgs (the latency kit's forced ICE path) exist only in Chromium. */
export function engineLaunch(engine = "chromium", chromiumArgs = []) {
  if (engine !== "chromium" && chromiumArgs.length) throw new TypeError(`Chromium flags ${chromiumArgs.join(" ")} cannot apply to ${engine}`);
  if (engine === "firefox") return { firefoxUserPrefs: { "media.navigator.streams.fake": true, "media.navigator.permission.disabled": true, "media.autoplay.default": 0 } };
  if (engine === "webkit") return {};
  return { args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required", "--enable-usermedia-screen-capturing", ...chromiumArgs] };
}

/** Firefox grants capture through its prefs and refuses these permission names. */
export const capturePermissions = (engine = "chromium") => (engine === "firefox" ? [] : ["camera", "microphone"]);
