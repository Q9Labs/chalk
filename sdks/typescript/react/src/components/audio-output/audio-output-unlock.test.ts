// @vitest-environment jsdom
/// <reference types="vitest/jsdom" />
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { unlockAudioOutput } from "./audio-output-unlock";

class FakeOscillator {
  static instances: FakeOscillator[] = [];
  readonly connect = vi.fn((node: unknown) => node);
  readonly start = vi.fn();
  readonly stop = vi.fn();
  readonly disconnect = vi.fn();

  constructor() {
    FakeOscillator.instances.push(this);
  }
}

class FakeGain {
  readonly gain = { value: 1 };
  readonly connect = vi.fn((node: unknown) => node);
  readonly disconnect = vi.fn();
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  state: "running" | "closed" = "running";
  readonly close = vi.fn(async () => {
    this.state = "closed";
  });
  readonly resume = vi.fn(async () => undefined);

  constructor() {
    FakeAudioContext.instances.push(this);
  }

  createMediaStreamDestination() {
    return { stream: {} };
  }

  createOscillator() {
    return new FakeOscillator();
  }

  createGain() {
    return new FakeGain();
  }
}

beforeEach(() => {
  document.body.innerHTML = "";
  FakeAudioContext.instances = [];
  FakeOscillator.instances = [];
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("closes the context and removes the silent element when the call releases its audio-output unlock", async () => {
  const unlock = unlockAudioOutput();
  const context = FakeAudioContext.instances[0];
  const element = document.querySelector("audio");
  expect(element?.isConnected).toBe(true);

  unlock.release();

  expect(FakeOscillator.instances[0].stop).toHaveBeenCalledTimes(1);
  expect(element?.isConnected).toBe(false);
  expect(context.close).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(context.state).toBe("closed"));
});
