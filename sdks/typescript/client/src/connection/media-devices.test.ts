import { describe, expect, it, vi } from "vitest";
import { recordDeviceFailure } from "../media/capture-error";
import { createBrowserMediaDevices, displayMediaConstraints, requireDisplayVideoTrack } from "./media-devices";

function fakeBrowser() {
  const denied = () => new DOMException("Permission denied", "NotAllowedError");
  const requests: MediaStreamConstraints[] = [];
  const browser = { allowNext: false };
  const getUserMedia = async (constraints: MediaStreamConstraints): Promise<MediaStream> => {
    requests.push(constraints);
    if (!browser.allowNext) throw denied();
    browser.allowNext = false;
    return { getTracks: () => [], getVideoTracks: () => [], getAudioTracks: () => [] } as unknown as MediaStream;
  };
  const status = Object.assign(new EventTarget(), { state: "denied" });
  const devices = createBrowserMediaDevices({ getUserMedia } as unknown as MediaDevices, { query: async () => status });
  return { devices, requests, browser, status };
}

describe("browser media devices after a refusal", () => {
  it("answers a repeated request for a refused microphone without asking the browser", async () => {
    const { devices, requests } = fakeBrowser();
    await expect(devices.getUserMedia({ audio: true, video: false })).rejects.toMatchObject({ name: "NotAllowedError" });
    for (let attempt = 0; attempt < 5; attempt++) await expect(devices.getUserMedia({ audio: true, video: false })).rejects.toMatchObject({ name: "NotAllowedError" });
    expect(requests).toHaveLength(1);
  });

  it("asks the browser again once its permission changes", async () => {
    const { devices, requests, status } = fakeBrowser();
    await expect(devices.getUserMedia({ audio: true })).rejects.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    status.dispatchEvent(new Event("change"));
    await expect(devices.getUserMedia({ audio: true })).rejects.toThrow();
    expect(requests).toHaveLength(2);
  });

  it("asks the browser again after the person acts", async () => {
    const { devices, requests } = fakeBrowser();
    await expect(devices.getUserMedia({ audio: true })).rejects.toThrow();
    devices.allowRetry?.();
    await expect(devices.getUserMedia({ audio: true })).rejects.toThrow();
    expect(requests).toHaveLength(2);
  });

  it("keeps the camera available while the microphone is refused", async () => {
    const { devices, requests, browser } = fakeBrowser();
    await expect(devices.getUserMedia({ audio: true })).rejects.toThrow();
    browser.allowNext = true;
    await expect(devices.getUserMedia({ audio: false, video: true })).resolves.toBeDefined();
    expect(requests).toHaveLength(2);
  });

  it("does not mark a device from a refused request for both, which names no device", async () => {
    const { devices, requests } = fakeBrowser();
    await expect(devices.getUserMedia({ audio: true, video: true })).rejects.toThrow();
    await expect(devices.getUserMedia({ audio: true, video: false })).rejects.toThrow();
    expect(requests).toHaveLength(2);
  });

  it("records the refusal once, not each time it is repeated", async () => {
    const { devices } = fakeBrowser();
    const records: unknown[] = [];
    const telemetry = { record: (event: unknown) => void records.push(event) };
    for (let attempt = 0; attempt < 4; attempt++) await devices.getUserMedia({ audio: true }).catch((cause: unknown) => recordDeviceFailure(telemetry, cause, "microphone"));
    await vi.waitFor(() => expect(records).toHaveLength(1));
  });
});

describe("screen share picker hints", () => {
  it("opens on tabs and lets Chrome move a tab share to another tab while still hiding the call's own tab", () => {
    expect(displayMediaConstraints()).toEqual({ video: { displaySurface: "browser", width: { max: 2560 }, height: { max: 1440 } }, audio: false, systemAudio: "exclude", selfBrowserSurface: "exclude", surfaceSwitching: "include" });
  });

  it("opens on the surface the person picked", () => {
    expect(displayMediaConstraints({ surface: "monitor" }).video).toMatchObject({ displaySurface: "monitor" });
  });

  it.each(["browser", "window", "monitor"] as const)("captures a %s at 1440p at most", (surface) => {
    expect(displayMediaConstraints({ surface }).video).toMatchObject({ width: { max: 2560 }, height: { max: 1440 } });
  });

  it("keeps tab switching when the person prefers a surface and shares its audio", () => {
    const hints = displayMediaConstraints({ surface: "browser", audio: true });
    expect(hints.video).toMatchObject({ displaySurface: "browser" });
    expect(hints.audio).toEqual({ suppressLocalAudioPlayback: false, echoCancellation: false, noiseSuppression: false, autoGainControl: false });
    expect(hints.surfaceSwitching).toBe("include");
  });
});

describe("display capture track", () => {
  const stream = (video: { contentHint: string }) => ({ getVideoTracks: () => [video], getTracks: () => [video] }) as unknown as MediaStream;

  it("keeps a shared screen's text sharp on a thin link", () => {
    expect(requireDisplayVideoTrack(stream({ contentHint: "" })).contentHint).toBe("detail");
  });

  it("keeps a hint the capture source already chose", () => {
    expect(requireDisplayVideoTrack(stream({ contentHint: "motion" })).contentHint).toBe("motion");
  });
});
