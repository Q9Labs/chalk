import { setImmediate } from "node:timers/promises";
import { vi } from "vitest";
import type { ConnectionMediaClient, ConnectionMediaDevices, ConnectionSyncClient } from "../../src/connection/dependencies";
import { DEVICES_OPEN_WITHIN_MS } from "../../src/connection/initial-capture";
import { stream, track } from "../../src/space-client/capture.test.helpers";
import { createCoreTestPlatform, opaqueAccessGrant } from "../../src/space-client/core.test.helpers";
import { createSpaceClientForPlatform } from "../../src/space-client/space-client";
import type { SpaceClient } from "../../src/space-client/types";

type Device = "microphone" | "camera";
type Prompt = { readonly asked: MediaStreamConstraints; readonly allow: () => Promise<Record<Device, MediaStreamTrack>>; readonly block: () => Promise<void> };

export const settle = async () => {
  for (let turn = 0; turn < 20; turn++) await setImmediate();
};

/** Joins and lets the time pass in which an already allowed device would have opened. */
export async function joinWithOpenPrompt(client: SpaceClient, intent: Readonly<Record<Device, boolean>>) {
  const joining = client.join(intent);
  await settle();
  await vi.advanceTimersByTimeAsync(DEVICES_OPEN_WITHIN_MS);
  await joining;
}

/** A call whose browser asks about each device and waits for the test to answer. Sync and the SFU accept everything at once. */
export function promptedCall({ syncReady = Promise.resolve(), getUserMedia }: { readonly syncReady?: Promise<void>; readonly getUserMedia?: ConnectionMediaDevices["getUserMedia"] } = {}) {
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
          ...platform.dependencies.mediaDevices,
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
