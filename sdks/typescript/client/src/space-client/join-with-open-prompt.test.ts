import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ConnectionMediaClient, ConnectionMediaDevices, ConnectionSyncClient } from "../connection/dependencies";
import { DEVICES_OPEN_WITHIN_MS } from "../connection/initial-capture";
import { createBrowserMediaDevices } from "../connection/media-devices";
import { stream, track } from "./capture.test.helpers";
import { createCoreTestPlatform, opaqueAccessGrant } from "./core.test.helpers";
import { createSpaceClientForPlatform } from "./space-client";
import type { SpaceClient } from "./types";

type Device = "microphone" | "camera";
type Prompt = { readonly asked: MediaStreamConstraints; readonly allow: () => Promise<Record<Device, MediaStreamTrack>>; readonly block: () => Promise<void> };

const settle = async () => {
  for (let turn = 0; turn < 20; turn++) await new Promise<void>((resolve) => setImmediate(resolve));
};

beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(() => void vi.useRealTimers());

/** Joins and lets the time pass in which an already allowed device would have opened. */
async function joinWithOpenPrompt(client: SpaceClient, intent: Readonly<Record<Device, boolean>>) {
  const joining = client.join(intent);
  await settle();
  await vi.advanceTimersByTimeAsync(DEVICES_OPEN_WITHIN_MS);
  await joining;
}

/** A call whose browser asks about each device and waits for the test to answer. Sync and the SFU accept everything at once. */
function promptedCall({ syncReady = Promise.resolve(), getUserMedia }: { readonly syncReady?: Promise<void>; readonly getUserMedia?: ConnectionMediaDevices["getUserMedia"] } = {}) {
  const platform = createCoreTestPlatform();
  const prompts: Prompt[] = [];
  const prepared = new Map<Device, MediaStreamTrack>();
  /** What the SFU carries, in the order it was told. */
  const published: string[] = [];
  const syncTargets: string[] = [];
  const items = new Map<Device, { participantId: string; source: Device; enabled: boolean; publicationId: string }>();
  const publish = (source: Device) => {
    const captured = prepared.get(source);
    if (!captured) throw new Error(`${source} was turned on with no track prepared`);
    captured.enabled = true;
    published.push(source);
    const kept = platform.media.getSnapshot().localTracks.filter((item) => item.source !== source);
    platform.media.emit({ ...platform.media.getSnapshot(), localTracks: [...kept, { source, enabled: true, publicationId: `${source}-1`, track: captured }] });
  };
  const base = platform.dependencies.createMediaClient(undefined as never);
  const media = {
    ...base,
    start: async (_stream: MediaStream, beforePublish: () => Promise<MediaStream>) => {
      const initial = await beforePublish();
      for (const item of initial.getTracks()) {
        const source = item.kind === "audio" ? "microphone" : "camera";
        prepared.set(source, item);
        publish(source);
      }
      await base.start(initial);
    },
    prepareLocalTrack: (source: Device, item: MediaStreamTrack) => {
      if (prepared.has(source)) throw new Error(`A ${source} track is already prepared`);
      prepared.set(source, item);
    },
    clearPreparedLocalTrack: async (source: Device) => void prepared.delete(source),
  } as unknown as ConnectionMediaClient;
  const accept = (source: Device) =>
    (async (enabled: boolean) => {
      syncTargets.push(`${source} ${enabled ? "on" : "off"}`);
      if (enabled && !published.includes(source)) publish(source);
      items.set(source, { participantId: "participant-1", source, enabled, publicationId: `${source}-1` });
      platform.emitSync({ ...platform.sync.getSnapshot(), media: { items: [...items.values()] } as never });
      return { operationId: source, name: `set_${source}_enabled`, serverOutcome: "satisfied", mediaPlaneOutcome: "satisfied" };
    }) as unknown as ConnectionSyncClient["setMicrophoneEnabled"];
  const sync = {
    ...platform.sync,
    start: async () => {
      await syncReady;
      await platform.sync.start();
    },
    setMicrophoneEnabled: accept("microphone"),
    setCameraEnabled: accept("camera"),
  } as ConnectionSyncClient;
  const ask = (asked: MediaStreamConstraints) =>
    new Promise<MediaStream>((resolve, reject) =>
      prompts.push({
        asked,
        allow: async () => {
          const tracks = { microphone: track("audio"), camera: track("video") };
          resolve(stream([...(asked.audio ? [tracks.microphone] : []), ...(asked.video ? [tracks.camera] : [])]));
          await settle();
          return tracks;
        },
        block: async () => {
          reject(new DOMException("Permission denied", "NotAllowedError"));
          await settle();
        },
      }),
    );
  const client = createSpaceClientForPlatform(
    { space: "space-1", getAccess: async () => opaqueAccessGrant("test") },
    {
      ...platform,
      dependencies: {
        ...platform.dependencies,
        mediaDevices: {
          getUserMedia: getUserMedia ?? ask,
          enumerateDevices: async () => [],
          releaseTrack: (released) => released.stop(),
        },
        createMediaClient: () => media,
        createSyncClient: () => sync,
      },
    },
  );
  const seen: Record<Device, string[]> = { microphone: [], camera: [] };
  client.subscribe(() => {
    for (const device of ["microphone", "camera"] as const) {
      const { state } = client.getSnapshot().media.local[device];
      if (client.getSnapshot().connection.status === "live" && seen[device].at(-1) !== state) seen[device].push(state);
    }
  });
  const state = (device: Device) => client.getSnapshot().media.local[device].state;
  return { client, prompts, published, syncTargets, state, seen, platform };
}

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
