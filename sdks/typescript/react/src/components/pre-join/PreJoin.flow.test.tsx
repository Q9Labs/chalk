// @vitest-environment jsdom
/// <reference types="vitest/jsdom" />
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PreJoin, type PreJoinProps, type PreJoinResult } from "./PreJoin";

const roots: ReturnType<typeof createRoot>[] = [];
let restoreNavigator: () => void = () => undefined;
let permissionState: PermissionState = "granted";
const requests: MediaStreamConstraints[] = [];
const stopped = new Set<MediaStreamTrack>();
const opened: MediaStreamTrack[] = [];

function mediaDevice(kind: MediaDeviceKind, deviceId: string): MediaDeviceInfo {
  return { deviceId, groupId: "group", kind, label: deviceId, toJSON: () => ({ deviceId, kind }) } as MediaDeviceInfo;
}

function mediaTrack(kind: "audio" | "video", deviceId: string): MediaStreamTrack {
  const track = { kind, readyState: "live", enabled: true, muted: false, getSettings: () => ({ deviceId }), addEventListener: () => undefined, removeEventListener: () => undefined, stop: () => stopped.add(track) } as unknown as MediaStreamTrack;
  opened.push(track);
  return track;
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

const requestedId = (request: boolean | MediaTrackConstraints | undefined, fallback: string) => (typeof request === "object" && typeof request.deviceId === "object" && "exact" in request.deviceId ? String(request.deviceId.exact) : fallback);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("localStorage", jsdom.window.localStorage);
  localStorage.clear();
  vi.stubGlobal("MediaStream", FakeMediaStream);
  permissionState = "granted";
  opened.length = 0;
  requests.length = 0;
  stopped.clear();
  const getUserMedia = async (constraints: MediaStreamConstraints) => {
    requests.push(constraints);
    if (permissionState === "denied") throw new DOMException("Permission denied", "NotAllowedError");
    const tracks: MediaStreamTrack[] = [];
    if (constraints.audio) tracks.push(mediaTrack("audio", requestedId(constraints.audio, "mic-a")));
    if (constraints.video) tracks.push(mediaTrack("video", requestedId(constraints.video, "cam-a")));
    return new FakeMediaStream(tracks) as unknown as MediaStream;
  };
  const mediaDevices = {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    enumerateDevices: async () => [mediaDevice("audioinput", "mic-a"), mediaDevice("videoinput", "cam-a"), mediaDevice("videoinput", "cam-b")],
    getUserMedia,
  } as unknown as MediaDevices;
  const values = [
    ["mediaDevices", mediaDevices],
    ["permissions", { query: async () => ({ state: permissionState, addEventListener: () => undefined, removeEventListener: () => undefined }) }],
  ] as const;
  const previous = values.map(([key]) => [key, Object.getOwnPropertyDescriptor(navigator, key)] as const);
  for (const [key, value] of values) Object.defineProperty(navigator, key, { configurable: true, value });
  restoreNavigator = () => {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(navigator, key, descriptor);
      else Reflect.deleteProperty(navigator, key);
    }
  };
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

async function mount(props: Partial<PreJoinProps> = {}): Promise<{ readonly joins: PreJoinResult[] }> {
  const joins: PreJoinResult[] = [];
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  roots.push(root);
  await act(async () => root.render(<PreJoin displayName="Hasan" onJoin={(join) => joins.push(join)} {...props} />));
  await flush();
  return { joins };
}

const button = (label: string) => {
  const found = [...document.querySelectorAll("button")].find((element) => element.getAttribute("aria-label") === label || element.textContent === label);
  if (!found) throw new Error(`No button "${label}"`);
  return found;
};

async function click(label: string): Promise<void> {
  await act(async () => button(label).click());
  await flush();
}

it("turns the microphone and camera on from the preview and hands both, with their devices and the host's name, to Join", async () => {
  const { joins } = await mount();
  expect(document.querySelector("#join-display-name")).toBeNull();
  await click("Turn on microphone");
  await click("Turn on camera");
  expect(button("Turn off microphone").getAttribute("aria-pressed")).toBe("true");
  expect(document.querySelector("video")?.getAttribute("aria-hidden")).toBe("false");
  await click("Join call");
  expect(joins).toEqual([{ microphone: true, camera: true, microphoneDeviceId: "mic-a", cameraDeviceId: "cam-a", displayName: "Hasan" }]);
});

it("turns an input back off and says the visitor joins muted", async () => {
  const { joins } = await mount({ initialDevices: { microphone: true, camera: true } });
  await click("Turn off microphone");
  expect(document.querySelector("[role=status]")?.textContent).toBe("You’ll join muted.");
  await click("Join call");
  expect(joins[0]).toMatchObject({ microphone: false, camera: true });
});

it("joins with the camera picked from the device list", async () => {
  const { joins } = await mount({ initialDevices: { microphone: false, camera: true } });
  await click("Camera: cam-a");
  const options = [...document.querySelectorAll("[role=listbox][aria-label=Camera] [role=option]")];
  expect(options.map((option) => option.textContent)).toEqual(["cam-a", "cam-b"]);
  await act(async () => (options[1] as HTMLButtonElement).click());
  await flush();
  expect(requests.at(-1)).toEqual({ audio: false, video: { deviceId: { exact: "cam-b" } } });
  await click("Join call");
  expect(joins[0]).toMatchObject({ camera: true, cameraDeviceId: "cam-b" });
});

it("shows the blocked card with the way back in, and still lets the visitor join with both off", async () => {
  permissionState = "denied";
  const { joins } = await mount();
  expect(document.querySelector("#access-card-title")?.textContent).toBe("Camera and microphone are blocked");
  requests.length = 0;
  await click("Try again");
  expect(requests.length).toBeGreaterThan(0);
  expect(document.querySelector("#access-card-title")?.textContent).toBe("Camera and microphone are blocked");
  await click("Not now");
  expect(document.querySelector("#access-card-title")).toBeNull();
  await click("Join call");
  expect(joins).toEqual([{ microphone: false, camera: false, displayName: "Hasan" }]);
});

it("asks for a name when the host app has none, and joins with what the visitor typed", async () => {
  const { joins } = await mount({ displayName: undefined });
  const input = document.querySelector<HTMLInputElement>("#join-display-name");
  expect(input).not.toBeNull();
  expect(button("Join call").disabled).toBe(true);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "  Nora ");
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("Join call");
  expect(joins[0]?.displayName).toBe("Nora");
});

it("shows an avatar beside each named person already in the call, and counts the rest", async () => {
  await mount({
    participants: [
      { displayName: "Nora", identityKind: "user" },
      { displayName: "Aria", identityKind: "agent" },
      { displayName: "Tomás", identityKind: "user" },
      { displayName: "Priya", identityKind: "user" },
    ],
  });
  const lobby = document.querySelector("[data-testid='lobby.participants']");
  const named = [...document.querySelectorAll("[data-testid='lobby.names'] b")].map((name) => name.textContent);
  expect(named.length).toBeGreaterThan(1);
  expect(lobby?.querySelector("[aria-hidden=true]")?.children).toHaveLength(named.length);
  expect(document.querySelector("[data-testid='lobby.names']")?.textContent).toContain(`${4 - named.length} others are in this call`);
});

it("gives the step its own themed root when a theme is passed", async () => {
  await mount({ theme: { colorScheme: "light" } });
  const root = document.querySelector("[data-chalk]");
  expect(root?.getAttribute("data-chalk-theme")).toBe("light");
  expect((root as HTMLElement | null)?.style.getPropertyValue("--chalk-canvas")).not.toBe("");
});

it("renders the call in place of the step on Join, with every preview track stopped before the call mounts", async () => {
  const stoppedWhenCallMounted: boolean[] = [];
  function Call({ join }: { readonly join: PreJoinResult }) {
    useEffect(() => {
      stoppedWhenCallMounted.push(...opened.map((track) => stopped.has(track)));
    }, []);
    return <p data-testid="call">{`${join.displayName} ${join.microphone} ${join.camera}`}</p>;
  }
  await mount({ initialDevices: { microphone: true, camera: true }, onJoin: undefined, children: (join) => <Call join={join} /> });
  expect(opened.length).toBeGreaterThan(0);
  await click("Join call");
  expect(document.querySelector("[data-testid=call]")?.textContent).toBe("Hasan true true");
  expect(document.querySelector("video")).toBeNull();
  expect(stoppedWhenCallMounted).toEqual(opened.map(() => true));
});
