// @vitest-environment jsdom
/// <reference types="vitest/jsdom" />
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePreJoinDevices, type PreJoinDevices } from "./usePreJoinDevices";

const roots: ReturnType<typeof createRoot>[] = [];
let restoreNavigator: () => void = () => undefined;

function mediaDevice(kind: MediaDeviceKind, deviceId: string): MediaDeviceInfo {
  return { deviceId, groupId: "group", kind, label: deviceId, toJSON: () => ({ deviceId, kind }) } as MediaDeviceInfo;
}

function mediaTrack(kind: "audio" | "video", deviceId: string): MediaStreamTrack {
  return {
    kind,
    readyState: "live",
    enabled: true,
    muted: false,
    getSettings: () => ({ deviceId }),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    stop: vi.fn(),
  } as unknown as MediaStreamTrack;
}

class FakeMediaStream {
  readonly #tracks: readonly MediaStreamTrack[];

  constructor(tracks: readonly MediaStreamTrack[] = []) {
    this.#tracks = [...tracks];
  }

  getTracks(): MediaStreamTrack[] {
    return [...this.#tracks];
  }

  getAudioTracks(): MediaStreamTrack[] {
    return this.#tracks.filter((track) => track.kind === "audio");
  }

  getVideoTracks(): MediaStreamTrack[] {
    return this.#tracks.filter((track) => track.kind === "video");
  }
}

function defineNavigatorProperties(values: ReadonlyArray<readonly [string, unknown]>): () => void {
  const previous = values.map(([key]) => [key, Object.getOwnPropertyDescriptor(navigator, key)] as const);
  for (const [key, value] of values) Object.defineProperty(navigator, key, { configurable: true, value });
  return () => {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(navigator, key, descriptor);
      else Reflect.deleteProperty(navigator, key);
    }
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("localStorage", jsdom.window.localStorage);
  localStorage.clear();
  vi.stubGlobal("MediaStream", FakeMediaStream);
  const permission = { state: "granted", addEventListener: () => undefined, removeEventListener: () => undefined } as unknown as PermissionStatus;
  const mediaDevices = {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    enumerateDevices: vi.fn(async () => [mediaDevice("audioinput", "microphone"), mediaDevice("videoinput", "camera"), mediaDevice("audiooutput", "speaker")]),
    getUserMedia: vi.fn(async (constraints: MediaStreamConstraints) => {
      const tracks: MediaStreamTrack[] = [];
      if (constraints.audio) tracks.push(mediaTrack("audio", "microphone"));
      if (constraints.video) tracks.push(mediaTrack("video", "camera"));
      return new FakeMediaStream(tracks) as unknown as MediaStream;
    }),
  } as unknown as MediaDevices;
  restoreNavigator = defineNavigatorProperties([
    ["mediaDevices", mediaDevices],
    ["permissions", { query: vi.fn(async () => permission) }],
  ]);
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  localStorage.clear();
  restoreNavigator();
  vi.unstubAllGlobals();
});

async function flush(): Promise<void> {
  await act(async () => {
    for (let count = 0; count < 12; count += 1) await Promise.resolve();
  });
}

async function mountDevices(options?: { readonly initialDevices?: { readonly microphone: boolean; readonly camera: boolean } }): Promise<() => PreJoinDevices> {
  let current: PreJoinDevices | undefined;
  function Probe() {
    current = usePreJoinDevices(options);
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  roots.push(root);
  await act(async () => root.render(<Probe />));
  await flush();
  return () => {
    const devices = current;
    if (!devices) throw new Error("PreJoin device probe did not render");
    return devices;
  };
}

it("keeps an untouched reload's temporary device state out of the remembered choice", async () => {
  const saved = { microphone: true, camera: true };
  localStorage.setItem("chalk.prejoin-devices", JSON.stringify(saved));
  const devices = await mountDevices({ initialDevices: { microphone: false, camera: true } });

  expect(devices().access).toBe("granted");
  expect(devices().commit()).toMatchObject({ microphone: false, camera: true });
  expect(JSON.parse(localStorage.getItem("chalk.prejoin-devices") ?? "{}")).toMatchObject(saved);
});

it("keeps mic and camera preferences when only the speaker changes before rejoining", async () => {
  const saved = { microphone: true, camera: true };
  localStorage.setItem("chalk.prejoin-devices", JSON.stringify(saved));
  const devices = await mountDevices({ initialDevices: { microphone: false, camera: true } });

  await act(async () => devices().selectSpeaker("speaker"));
  devices().commit();
  expect(JSON.parse(localStorage.getItem("chalk.prejoin-devices") ?? "{}")).toMatchObject({ ...saved, speakerDeviceId: "speaker" });
});

it("remembers an input the visitor changes before rejoining", async () => {
  localStorage.setItem("chalk.prejoin-devices", JSON.stringify({ microphone: true, camera: true }));
  const devices = await mountDevices({ initialDevices: { microphone: false, camera: true } });

  await act(async () => devices().setMicrophoneOn(true));
  await flush();
  devices().commit();
  expect(JSON.parse(localStorage.getItem("chalk.prejoin-devices") ?? "{}")).toMatchObject({ microphone: true, camera: true });
});

it("opens the working input when the other input permission is denied", async () => {
  restoreNavigator();
  const permissionState = { camera: "granted", microphone: "denied" };
  const mediaDevices = {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    enumerateDevices: vi.fn(async () => [mediaDevice("audioinput", "microphone"), mediaDevice("videoinput", "camera"), mediaDevice("audiooutput", "speaker")]),
    getUserMedia: vi.fn(async (constraints: MediaStreamConstraints) => {
      if (constraints.audio) throw new DOMException("denied", "NotAllowedError");
      return new FakeMediaStream([mediaTrack("video", "camera")]) as unknown as MediaStream;
    }),
  } as unknown as MediaDevices;
  restoreNavigator = defineNavigatorProperties([
    ["mediaDevices", mediaDevices],
    ["permissions", { query: vi.fn(async ({ name }: PermissionName) => ({ state: permissionState[name as "camera" | "microphone"], addEventListener: () => undefined, removeEventListener: () => undefined })) }],
  ]);
  const devices = await mountDevices({ initialDevices: { microphone: true, camera: true } });

  expect(devices().access).toBe("granted");
  expect(devices().joinOptions).toMatchObject({ microphone: false, camera: true });
});

it("does not prompt an unset input when the other input permission is denied", async () => {
  restoreNavigator();
  const permissionState = { camera: "prompt", microphone: "denied" };
  const requests: MediaStreamConstraints[] = [];
  const getUserMedia = async (constraints: MediaStreamConstraints) => {
    requests.push(constraints);
    return new FakeMediaStream([]) as unknown as MediaStream;
  };
  restoreNavigator = defineNavigatorProperties([
    [
      "mediaDevices",
      {
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        enumerateDevices: vi.fn(async () => [mediaDevice("audioinput", "microphone"), mediaDevice("videoinput", "camera")]),
        getUserMedia,
      } as unknown as MediaDevices,
    ],
    ["permissions", { query: vi.fn(async ({ name }: PermissionName) => ({ state: permissionState[name as "camera" | "microphone"], addEventListener: () => undefined, removeEventListener: () => undefined })) }],
  ]);
  const devices = await mountDevices({ initialDevices: { microphone: true, camera: true } });

  expect(devices().access).toBe("blocked");
  expect(requests).toEqual([]);
});

it("tries capture again when access is requested after a refusal", async () => {
  restoreNavigator();
  const requests: MediaStreamConstraints[] = [];
  const getUserMedia = async (constraints: MediaStreamConstraints) => {
    requests.push(constraints);
    throw new DOMException("denied", "NotAllowedError");
  };
  const granted = { state: "granted", addEventListener: () => undefined, removeEventListener: () => undefined } as unknown as PermissionStatus;
  restoreNavigator = defineNavigatorProperties([
    [
      "mediaDevices",
      {
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        enumerateDevices: vi.fn(async () => [mediaDevice("audioinput", "microphone"), mediaDevice("videoinput", "camera")]),
        getUserMedia,
      } as unknown as MediaDevices,
    ],
    ["permissions", { query: vi.fn(async () => granted) }],
  ]);
  const devices = await mountDevices({ initialDevices: { microphone: true, camera: true } });

  await act(async () => devices().requestAccess());
  await flush();
  const firstCount = requests.length;
  expect(firstCount).toBeGreaterThan(0);
  expect(devices().access).toBe("blocked");

  await act(async () => devices().requestAccess());
  await flush();
  expect(requests.length).toBeGreaterThan(firstCount);
});

it("uses a granted camera when the microphone permission is still unset on reload", async () => {
  restoreNavigator();
  const permissionState = { camera: "granted", microphone: "prompt" };
  const requests: MediaStreamConstraints[] = [];
  const mediaDevices = {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    enumerateDevices: vi.fn(async () => [mediaDevice("audioinput", "microphone"), mediaDevice("videoinput", "camera"), mediaDevice("audiooutput", "speaker")]),
    getUserMedia: vi.fn(async (constraints: MediaStreamConstraints) => {
      requests.push(constraints);
      return new FakeMediaStream(constraints.video ? [mediaTrack("video", "camera")] : []) as unknown as MediaStream;
    }),
  } as unknown as MediaDevices;
  restoreNavigator = defineNavigatorProperties([
    ["mediaDevices", mediaDevices],
    ["permissions", { query: vi.fn(async ({ name }: PermissionName) => ({ state: permissionState[name as "camera" | "microphone"], addEventListener: () => undefined, removeEventListener: () => undefined })) }],
  ]);
  const devices = await mountDevices({ initialDevices: { microphone: false, camera: true } });

  expect(devices().access).toBe("ask");
  expect(requests).toEqual([{ audio: false, video: true }]);
  expect(devices().joinOptions).toMatchObject({ microphone: false, camera: true });
});
