import { expect, it } from "vitest";
import type { ConnectionMediaClient, ConnectionSyncClient } from "../connection/dependencies";
import { createCoreTestPlatform, opaqueAccessGrant } from "./core.test.helpers";
import { stream, track } from "./capture.test.helpers";
import { createSpaceClientForPlatform } from "./space-client";

/**
 * Sync and the SFU answer only when the test lets them, so a slow round trip of any length is the time between two steps,
 * and the button's flip is measured against it without sleeping.
 */
function slowCall({ enumerateDevices }: { readonly enumerateDevices?: () => Promise<MediaDeviceInfo[]> } = {}) {
  const platform = createCoreTestPlatform();
  const microphone = track("audio");
  const answers: { readonly enabled: boolean; readonly answer: () => void }[] = [];
  const parks: (() => void)[] = [];
  let item = { participantId: "participant-1", source: "microphone" as const, enabled: false, publicationId: null as string | null };
  const emitSync = () => platform.emitSync({ ...platform.sync.getSnapshot(), media: { items: [{ ...item }] } as never });
  // Sync's answer to an on brings the SFU publication and the projection that shows it.
  const setMicrophoneEnabled: ConnectionSyncClient["setMicrophoneEnabled"] = (enabled) =>
    new Promise((resolve) =>
      answers.push({
        enabled,
        answer: () => {
          if (enabled) platform.media.emit({ ...platform.media.getSnapshot(), localTracks: [{ source: "microphone", enabled: true, publicationId: "publication-1", track: microphone }] });
          item = { ...item, enabled, publicationId: "publication-1" };
          emitSync();
          resolve({ operationId: "microphone", name: "set_microphone_enabled", serverOutcome: "satisfied", mediaPlaneOutcome: "satisfied" });
        },
      }),
    );
  const media = {
    ...platform.dependencies.createMediaClient(undefined as never),
    closeForcedLocalPublication: () => new Promise<void>((resolve) => parks.push(resolve)),
  } as ConnectionMediaClient;
  const client = createSpaceClientForPlatform(
    { space: "space-1", getAccess: async () => opaqueAccessGrant("test") },
    {
      ...platform,
      dependencies: {
        ...platform.dependencies,
        mediaDevices: { getUserMedia: async () => stream([microphone]), enumerateDevices: enumerateDevices ?? (async () => []), releaseTrack: (released) => released.stop() },
        createMediaClient: () => media,
        createSyncClient: () => ({ ...platform.sync, setMicrophoneEnabled }),
      },
    },
  );
  return { client, microphone, answers, parks, state: () => client.getSnapshot().media.local.microphone.state };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

it("shows the microphone muted, and stops it, before Sync or the SFU answers the mute", async () => {
  const { client, microphone, answers, parks, state } = slowCall();
  try {
    await client.join({ microphone: false, camera: false });
    const on = client.media.setMicrophoneEnabled(true);
    await flush();
    answers.shift()!.answer();
    await on;
    expect(state()).toBe("enabled");

    const flipped = new Promise<number>((resolve) => {
      const unsubscribe = client.subscribe(() => {
        if (state() !== "disabled") return;
        unsubscribe();
        resolve(performance.now());
      });
    });
    const clicked = performance.now();
    const off = client.media.setMicrophoneEnabled(false);
    expect(await flipped).toBeLessThan(clicked + 50);
    expect(microphone.enabled).toBe(false);
    // Sync and the SFU have not answered yet: however long their round trips take, the button already shows muted.
    expect(answers.map((pending) => pending.enabled)).toEqual([false]);
    expect(parks).toHaveLength(1);
    for (const park of parks.splice(0)) park();
    answers.shift()!.answer();
    await off;
    expect(state()).toBe("disabled");
  } finally {
    client.dispose();
  }
});

it("sends a cold unmute to Sync without waiting for the device list", async () => {
  const devices = Promise.withResolvers<MediaDeviceInfo[]>();
  const { client, answers, state } = slowCall({ enumerateDevices: () => devices.promise });
  try {
    await client.join({ microphone: false, camera: false });
    const on = client.media.setMicrophoneEnabled(true);
    // The device list never answers: on macOS it can take hundreds of milliseconds after the first capture.
    for (let turn = 0; turn < 10 && answers.length === 0; turn++) await flush();
    expect(answers.map((pending) => pending.enabled)).toEqual([true]);
    answers.shift()!.answer();
    await on;
    expect(state()).toBe("enabled");
  } finally {
    devices.resolve([]);
    client.dispose();
  }
});
