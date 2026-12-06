import { afterEach, expect, it, vi } from "vitest";
import { browserAllowsAutomaticEntry } from "./browser-autoplay";

afterEach(() => vi.unstubAllGlobals());

it("uses the browser's media autoplay policy when it answers", () => {
  vi.stubGlobal("navigator", { getAutoplayPolicy: () => "disallowed" });
  vi.stubGlobal(
    "AudioContext",
    class {
      readonly state = "running";
      async close() {}
    },
  );

  expect(browserAllowsAutomaticEntry()).toBe(false);
});

it("treats a running fallback probe as automatic entry and a suspended probe as blocked", () => {
  vi.stubGlobal("navigator", {});
  vi.stubGlobal(
    "AudioContext",
    class {
      readonly state = "running";
      async close() {}
    },
  );
  expect(browserAllowsAutomaticEntry()).toBe(true);

  vi.stubGlobal(
    "AudioContext",
    class {
      readonly state = "suspended";
      async close() {}
    },
  );
  expect(browserAllowsAutomaticEntry()).toBe(false);
});

it("fails closed when the probe cannot open and preserves automatic entry where AudioContext is absent", () => {
  vi.stubGlobal("navigator", {});
  vi.stubGlobal(
    "AudioContext",
    class {
      constructor() {
        throw new Error("Audio output is unavailable");
      }
    },
  );
  expect(browserAllowsAutomaticEntry()).toBe(false);

  vi.stubGlobal("AudioContext", undefined);
  expect(browserAllowsAutomaticEntry()).toBe(true);
});
