import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEVICES_OPEN_WITHIN_MS } from "../connection/initial-capture";
import { createBrowserMediaDevices } from "../connection/media-devices";
import { joinWithOpenPrompt, promptedCall, settle } from "../../tests/helpers/open-prompt";

beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(() => void vi.useRealTimers());

it("puts the person in the call while the browser is still asking, then publishes what they allow", async () => {
  const { client, prompts, published, syncTargets, state, seen } = promptedCall();
  try {
    await joinWithOpenPrompt(client, { microphone: true, camera: true });
    expect(client.getSnapshot().connection.status).toBe("live");
    expect(prompts.map(({ asked }) => [Boolean(asked.audio), Boolean(asked.video)])).toEqual([[true, true]]);
    expect(published).toEqual([]);
    expect([state("microphone"), state("camera")]).toEqual(["requesting", "requesting"]);

    await prompts[0]!.allow();
    expect(published.toSorted()).toEqual(["camera", "microphone"]);
    expect(syncTargets.toSorted()).toEqual(["camera on", "microphone on"]);
    // Neither button passes through "off" between the prompt and the publication.
    expect(seen).toEqual({ microphone: ["requesting", "enabled"], camera: ["requesting", "enabled"] });
    expect(client.getSnapshot().connection.lastError).toBeNull();
  } finally {
    client.dispose();
  }
});

it("publishes with the join itself when the devices are ready first, as before", async () => {
  const sync = Promise.withResolvers<void>();
  const { client, prompts, published, seen } = promptedCall({ syncReady: sync.promise });
  try {
    const joining = client.join({ microphone: true, camera: true });
    await settle();
    await prompts[0]!.allow();
    expect(published).toEqual([]);
    sync.resolve();
    await joining;
    expect(published.toSorted()).toEqual(["camera", "microphone"]);
    await settle();
    expect(seen.microphone).not.toContain("disabled");
    expect(seen.microphone.at(-1)).toBe("enabled");
  } finally {
    client.dispose();
  }
});

it("carries a device that opens after the call is ready, so nobody who already allowed it joins without it", async () => {
  const { client, prompts, published, seen } = promptedCall();
  try {
    const joining = client.join({ microphone: true, camera: true });
    await settle();
    await vi.advanceTimersByTimeAsync(DEVICES_OPEN_WITHIN_MS - 1);
    expect(client.getSnapshot().connection.status).not.toBe("live");
    await prompts[0]!.allow();
    await joining;
    expect(published.toSorted()).toEqual(["camera", "microphone"]);
    await settle();
    expect(seen).toEqual({ microphone: ["requesting", "enabled"], camera: ["requesting", "enabled"] });
  } finally {
    client.dispose();
  }
});

it("keeps the person in the call and says which device the browser refused", async () => {
  const { client, prompts, published, state } = promptedCall();
  try {
    await joinWithOpenPrompt(client, { microphone: true, camera: false });
    await prompts[0]!.block();
    expect(client.getSnapshot().connection).toMatchObject({ status: "live", lastError: { code: "media.permission_denied", devices: ["microphone"] } });
    expect(state("microphone")).toBe("disabled");
    expect(published).toEqual([]);
  } finally {
    client.dispose();
  }
});

it("publishes the microphone the person allows when the camera is refused", async () => {
  const { client, prompts, published, state } = promptedCall();
  try {
    await joinWithOpenPrompt(client, { microphone: true, camera: true });
    await prompts[0]!.block();
    await prompts[1]!.allow();
    // The microphone is already heard while the browser asks about the camera.
    expect(published).toEqual(["microphone"]);
    expect([state("microphone"), state("camera")]).toEqual(["enabled", "requesting"]);
    await prompts[2]!.block();
    expect(client.getSnapshot().connection.lastError).toMatchObject({ code: "media.permission_denied", devices: ["camera"] });
    expect([state("microphone"), state("camera")]).toEqual(["enabled", "disabled"]);
  } finally {
    client.dispose();
  }
});

it("releases a track the browser hands over after the person left", async () => {
  const { client, prompts, published } = promptedCall();
  try {
    await joinWithOpenPrompt(client, { microphone: true, camera: true });
    await client.leave();
    const tracks = await prompts[0]!.allow();
    expect([tracks.microphone.readyState, tracks.camera.readyState]).toEqual(["ended", "ended"]);
    expect(published).toEqual([]);
  } finally {
    client.dispose();
  }
});

it("releases the track, still unheard, when the person turned the microphone off while the browser was asking", async () => {
  const { client, prompts, published, state } = promptedCall();
  try {
    await joinWithOpenPrompt(client, { microphone: true, camera: false });
    await client.media.setMicrophoneEnabled(false);
    expect(state("microphone")).toBe("disabled");
    const { microphone } = await prompts[0]!.allow();
    expect(microphone.readyState).toBe("ended");
    expect(published).toEqual([]);
    expect(state("microphone")).toBe("disabled");
  } finally {
    client.dispose();
  }
});

it("publishes once when the person turned the microphone off and on again while the browser was asking", async () => {
  const { client, prompts, published, state } = promptedCall();
  try {
    await joinWithOpenPrompt(client, { microphone: true, camera: false });
    await client.media.setMicrophoneEnabled(false);
    const on = client.media.setMicrophoneEnabled(true);
    await settle();
    const first = await prompts[0]!.allow();
    const second = await prompts[1]!.allow();
    await on;
    expect(published).toEqual(["microphone"]);
    expect([first.microphone.readyState, second.microphone.readyState]).toEqual(["ended", "live"]);
    expect(state("microphone")).toBe("enabled");
  } finally {
    client.dispose();
  }
});

it("releases a track the browser hands over after the person gave the join up", async () => {
  const { client, prompts } = promptedCall({ syncReady: new Promise(() => undefined) });
  try {
    const joining = client.join({ microphone: true, camera: false });
    await settle();
    void client.leave();
    await expect(joining).rejects.toThrow();
    const { microphone } = await prompts[0]!.allow();
    expect(microphone.readyState).toBe("ended");
  } finally {
    client.dispose();
  }
});

it("still fails the join at once on a page that can never capture", async () => {
  const unsupported = createBrowserMediaDevices(undefined, undefined);
  const { client } = promptedCall({ syncReady: new Promise(() => undefined), getUserMedia: unsupported.getUserMedia });
  try {
    await expect(client.join({ microphone: true, camera: false })).rejects.toMatchObject({ code: "environment.unsupported" });
  } finally {
    client.dispose();
  }
});

it.each(["microphone", "camera"] as const)("publishes the %s the person picks while the browser is asking about the old one", async (device) => {
  const { client, prompts, published, state } = promptedCall();
  const select = device === "microphone" ? client.media.selectMicrophone : client.media.selectCamera;
  try {
    await joinWithOpenPrompt(client, { microphone: device === "microphone", camera: device === "camera" });
    const picking = select("headset");
    await settle();
    const first = await prompts[0]!.allow();
    const second = await prompts[1]!.allow();
    await picking;
    await settle();
    expect(JSON.stringify(prompts[1]!.asked)).toContain("headset");
    expect([first[device].readyState, second[device].readyState]).toEqual(["ended", "live"]);
    expect(published).toEqual([device]);
    expect(state(device)).toBe("enabled");
  } finally {
    client.dispose();
  }
});

it("says nothing about a device the person turned off before blocking it", async () => {
  const { client, prompts, state } = promptedCall();
  try {
    await joinWithOpenPrompt(client, { microphone: true, camera: false });
    await client.media.setMicrophoneEnabled(false);
    await prompts[0]!.block();
    expect(client.getSnapshot().connection).toMatchObject({ status: "live", lastError: null });
    expect(state("microphone")).toBe("disabled");
  } finally {
    client.dispose();
  }
});
