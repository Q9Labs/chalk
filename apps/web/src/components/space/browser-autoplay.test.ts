// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserAllowsAutomaticEntry } from "./browser-autoplay";

function audioContext(state: AudioContextState) {
  return class {
    readonly state = state;
    close() {
      return Promise.resolve();
    }
  };
}

beforeEach(() => {
  vi.stubGlobal("AudioContext", audioContext("running"));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it("uses the browser's media autoplay policy when it answers", () => {
  vi.stubGlobal("navigator", { getAutoplayPolicy: () => "disallowed" });

  expect(browserAllowsAutomaticEntry()).toBe(false);
});

it("treats a running AudioContext as automatic entry", () => {
  vi.stubGlobal("navigator", {});

  expect(browserAllowsAutomaticEntry()).toBe(true);
});

it("treats a suspended AudioContext as blocked even when the media policy allows playback", () => {
  vi.stubGlobal("navigator", { getAutoplayPolicy: () => "allowed" });
  vi.stubGlobal("AudioContext", audioContext("suspended"));

  expect(browserAllowsAutomaticEntry()).toBe(false);
});

it("ignores an AudioContext close rejection", () => {
  vi.stubGlobal("navigator", {});
  vi.stubGlobal(
    "AudioContext",
    class {
      readonly state = "running";
      close() {
        return Promise.reject(new Error("close failed"));
      }
    },
  );

  expect(browserAllowsAutomaticEntry()).toBe(true);
});
