import { afterEach, describe, expect, it, vi } from "vitest";
import { createBrowserMediaDevices } from "../../connection/media-devices";
import { createDeviceCapability } from "../../device-tier/device-tier";
import { setDeviceCapability } from "../../device-tier/shared";
import { track as fakeTrack } from "../../space-client/capture.test.helpers";
import { configureNoiseSuppression, getNoiseSuppression } from "./index";
import type { WorkletCommand, WorkletEvent } from "./worklet-protocol";

// Chromium keeps a microphone's processing as captured: `applyConstraints({ noiseSuppression })` resolves but changes nothing.
// Each capture is counted, because on a real device every one reopens it (300 to 600 ms on macOS), which CI's fake device hides.
function chromiumMicrophone() {
  const captures: MediaStreamConstraints[] = [];
  const mediaDevices = {
    getUserMedia: async (constraints: MediaStreamConstraints) => {
      captures.push(constraints);
      const audio = constraints.audio as MediaTrackConstraints;
      const track = fakeTrack("audio");
      track.getSettings = () => ({ deviceId: "mic-1", noiseSuppression: audio.noiseSuppression as boolean });
      track.getConstraints = () => audio;
      return new MediaStream([track]);
    },
  } as unknown as MediaDevices;
  return { captures, devices: createBrowserMediaDevices(mediaDevices, undefined) };
}

/** An AudioWorklet whose model answers `ready`, or `failed` when `fails`. */
function stubAudio({ fails = false } = {}) {
  vi.stubGlobal(
    "MediaStream",
    class {
      readonly #tracks: MediaStreamTrack[];
      constructor(tracks: MediaStreamTrack[] = []) {
        this.#tracks = [...tracks];
      }
      getTracks = () => [...this.#tracks];
      getAudioTracks = () => this.#tracks.filter((track) => track.kind === "audio");
      getVideoTracks = () => this.#tracks.filter((track) => track.kind === "video");
    },
  );
  const node = () => ({ connect: <T>(next: T) => next, disconnect: () => {} });
  vi.stubGlobal(
    "AudioContext",
    class {
      state = "running";
      audioWorklet = { addModule: async () => {} };
      createMediaStreamSource = node;
      createMediaStreamDestination = () => ({ stream: new MediaStream([fakeTrack("audio")]) });
      close = async () => {};
    },
  );
  vi.stubGlobal(
    "AudioWorkletNode",
    class {
      readonly port = {
        onmessage: null as ((event: MessageEvent<WorkletEvent>) => void) | null,
        postMessage: (command: WorkletCommand) => {
          if (command.type !== "load") return;
          queueMicrotask(() => this.port.onmessage?.({ data: fails ? { type: "failed", message: "model failed" } : { type: "ready" } } as MessageEvent<WorkletEvent>));
        },
        close: () => {},
      };
      connect = <T>(next: T) => next;
      disconnect = () => {};
    },
  );
  vi.stubGlobal("fetch", async () => new Response(new ArrayBuffer(8)));
  configureNoiseSuppression({ workletUrl: "https://app.test/worklet.js", gtcrnWasmUrl: "https://app.test/gtcrn.wasm" });
}

describe("a cold microphone with GTCRN", () => {
  afterEach(() => {
    setDeviceCapability(undefined);
    vi.unstubAllGlobals();
  });

  it("opens the microphone once, raw, when the model runs", async () => {
    setDeviceCapability(createDeviceCapability({ hints: { cores: 10, memoryGb: 16, mobile: false, wasmSimd: true }, appVersion: "test" }));
    stubAudio();
    const { captures, devices } = chromiumMicrophone();
    const stream = await devices.getUserMedia({ audio: true, video: false });
    expect(getNoiseSuppression().engine).toBe("gtcrn");
    expect(captures).toHaveLength(1);
    expect(captures[0]!.audio).toMatchObject({ echoCancellation: true, autoGainControl: true, noiseSuppression: false });
    stream.getAudioTracks()[0]!.stop();
  });

  it("gives the browser's suppressor back with a second capture when the model does not start", async () => {
    setDeviceCapability(createDeviceCapability({ hints: { cores: 10, memoryGb: 16, mobile: false, wasmSimd: true }, appVersion: "test" }));
    stubAudio({ fails: true });
    const { captures, devices } = chromiumMicrophone();
    const stream = await devices.getUserMedia({ audio: true, video: false });
    expect(getNoiseSuppression().engine).toBe("browser_dsp");
    expect(captures.map((constraints) => (constraints.audio as MediaTrackConstraints).noiseSuppression)).toEqual([false, true]);
    expect(stream.getAudioTracks()[0]!.getSettings()).toMatchObject({ deviceId: "mic-1", noiseSuppression: true });
    stream.getAudioTracks()[0]!.stop();
  });

  it("captures with the browser's suppressor at once once the device measured low", async () => {
    setDeviceCapability(createDeviceCapability({ hints: { cores: 2, mobile: true }, appVersion: "test" }));
    stubAudio();
    const { captures, devices } = chromiumMicrophone();
    // The first capture cannot know the tier yet: it guesses GTCRN and captures again when the device measures low.
    await devices.getUserMedia({ audio: true, video: false });
    expect(captures.map((constraints) => (constraints.audio as MediaTrackConstraints).noiseSuppression)).toEqual([false, true]);
    expect(getNoiseSuppression()).toMatchObject({ engine: "browser_dsp", tier: "low" });
    captures.length = 0;
    await devices.getUserMedia({ audio: true, video: false });
    expect(captures.map((constraints) => (constraints.audio as MediaTrackConstraints).noiseSuppression)).toEqual([true]);
  });
});
