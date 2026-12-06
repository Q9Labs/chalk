// @vitest-environment jsdom

import { afterEach, expect, it, vi } from "vitest";
import { browserAllowsAutomaticEntry } from "./browser-autoplay";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("uses the browser's media autoplay policy when it answers", async () => {
  vi.stubGlobal("navigator", { getAutoplayPolicy: () => "disallowed" });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);

  await expect(browserAllowsAutomaticEntry()).resolves.toBe(false);
});

it("treats a playback probe that starts as automatic entry", async () => {
  vi.stubGlobal("navigator", {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);

  await expect(browserAllowsAutomaticEntry()).resolves.toBe(true);
});

it("treats only an autoplay refusal as blocked", async () => {
  vi.stubGlobal("navigator", {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockRejectedValue(new DOMException("blocked", "NotAllowedError"));
  await expect(browserAllowsAutomaticEntry()).resolves.toBe(false);

  vi.restoreAllMocks();
  vi.spyOn(HTMLMediaElement.prototype, "play").mockRejectedValue(new DOMException("unsupported", "NotSupportedError"));
  await expect(browserAllowsAutomaticEntry()).resolves.toBe(true);
});
