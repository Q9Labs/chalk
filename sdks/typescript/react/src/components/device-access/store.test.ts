import { describe, expect, it, vi } from "vitest";
import type { ClientFailure } from "@q9labsai/chalk-client";
import { resolveAccess } from "./resolve";
import { DeviceAccessStore } from "./store";
import type { DevicePorts } from "./ports";

const denied: ClientFailure = { code: "media.permission_denied", message: "Microphone permission was denied", recoverable: true } as ClientFailure;

function ports(state: string) {
  const status = Object.assign(new EventTarget(), { state });
  const devicePorts: DevicePorts = {
    permissions: { query: async () => status },
    mediaDevices: undefined,
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
    touchPoints: 0,
  };
  return { devicePorts, status };
}

async function reported(devicePorts: DevicePorts, retry: () => Promise<unknown>) {
  const store = new DeviceAccessStore(devicePorts, async () => ({ resolveAccess }));
  store.subscribe(() => undefined);
  await store.report("microphone", denied, retry);
  return store;
}

describe("a refused microphone", () => {
  it("is not retried when the page regains focus", async () => {
    const { devicePorts } = ports("granted");
    const retries: number[] = [];
    const retry = async () => void retries.push(retries.length);
    const page = new EventTarget();
    vi.stubGlobal("window", page);
    await reported(devicePorts, retry);
    page.dispatchEvent(new Event("focus"));
    vi.unstubAllGlobals();
    expect(retries).toHaveLength(0);
  });

  it("loses its card but stays off when the browser permission turns granted, in every tab", async () => {
    // One permission change reaches every open Chalk tab; none of them may open a live microphone without a click.
    const { devicePorts, status } = ports("denied");
    const retries: number[] = [];
    const retry = async () => void retries.push(retries.length);
    const tabs = [await reported(devicePorts, retry), await reported(devicePorts, retry), await reported(devicePorts, retry)];
    for (const tab of tabs) expect(tab.getSnapshot().issues.microphone?.reason.kind).toBe("blocked-browser");
    status.state = "granted";
    status.dispatchEvent(new Event("change"));
    await vi.waitFor(() => {
      for (const tab of tabs) expect(tab.getSnapshot().issues.microphone).toBeUndefined();
    });
    expect(retries).toHaveLength(0);
    // The person's own click still runs the command, once the card is back.
    await tabs[0]?.report("microphone", denied, retry);
    await tabs[0]?.retry("microphone");
    expect(retries).toHaveLength(1);
  });

  it("says it is still blocked only after a retry that failed", async () => {
    const { devicePorts } = ports("denied");
    const retries: number[] = [];
    const retry = async () => void retries.push(retries.length);
    const store = await reported(devicePorts, retry);
    expect(store.getSnapshot().issues.microphone?.stillBlocked).toBe(false);
    await store.retry("microphone");
    await store.report("microphone", denied, retry);
    expect(store.getSnapshot().issues.microphone?.stillBlocked).toBe(true);
    store.clear("microphone");
    await store.report("microphone", denied, retry);
    expect(store.getSnapshot().issues.microphone?.stillBlocked).toBe(false);
  });

  it("is retried on the person's request, one run at a time", async () => {
    const { devicePorts } = ports("denied");
    const retries: number[] = [];
    const retry = async () => void retries.push(retries.length);
    const store = await reported(devicePorts, retry);
    await Promise.all([store.retry("microphone"), store.retry("microphone")]);
    expect(retries).toHaveLength(1);
  });
});

describe("a blocked microphone or camera", () => {
  const busy = { code: "media.device_busy", message: "Camera is in use", recoverable: true } as ClientFailure;
  const nothing = async () => undefined;

  async function blockedStore() {
    const store = new DeviceAccessStore(ports("denied").devicePorts, async () => ({ resolveAccess }));
    store.subscribe(() => undefined);
    return store;
  }

  const openCards = (store: DeviceAccessStore) => (["microphone", "camera", "screen"] as const).filter((device) => store.getSnapshot().issues[device]?.open);

  it("shows one card, the microphone's, when a join refuses both, whichever is reported first", async () => {
    for (const order of [
      ["camera", "microphone"],
      ["microphone", "camera"],
    ] as const) {
      const store = await blockedStore();
      for (const device of order) await store.report(device, denied, nothing, { atJoin: true });
      expect(openCards(store)).toEqual(["microphone"]);
      expect(store.getSnapshot().issues.camera?.stays).toBe(true);
    }
  });

  it("opens the camera's card in front when the person turns the camera on and it is refused", async () => {
    const store = await blockedStore();
    await store.report("microphone", denied, nothing, { atJoin: true });
    await store.report("camera", denied, nothing);
    expect(openCards(store)).toEqual(["camera"]);
    store.clear("camera");
    expect(openCards(store)).toEqual(["microphone"]);
  });

  it("brings the camera's card forward from its button, and the microphone's back once the camera is allowed", async () => {
    const store = await blockedStore();
    await store.report("microphone", denied, nothing, { atJoin: true });
    await store.report("camera", denied, nothing, { atJoin: true });
    store.setOpen("camera", true);
    expect(openCards(store)).toEqual(["camera"]);
    store.clear("camera");
    expect(openCards(store)).toEqual(["microphone"]);
  });

  it("comes back once a card that closes, such as a busy camera, is closed", async () => {
    const store = await blockedStore();
    await store.report("microphone", denied, nothing);
    await store.report("camera", busy, nothing);
    expect(store.getSnapshot().issues.camera?.stays).toBe(false);
    expect(openCards(store)).toEqual(["camera"]);
    store.setOpen("camera", false);
    expect(openCards(store)).toEqual(["microphone"]);
  });

  it("stays closed after the person closes it on a phone, until the next refusal", async () => {
    const store = await blockedStore();
    await store.report("microphone", denied, nothing);
    store.setOpen("microphone", false);
    expect(openCards(store)).toEqual([]);
    await store.report("microphone", denied, nothing);
    expect(openCards(store)).toEqual(["microphone"]);
  });
});
