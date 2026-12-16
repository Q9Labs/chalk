import { expect, it } from "vitest";
import { ManualClock } from "../../tests/helpers/manual-clock";
import { stream, track } from "./capture.test.helpers";
import { createCoreTestPlatform, opaqueAccessGrant } from "./core.test.helpers";
import { createSpaceClientForPlatform } from "./space-client";

const IDLE_MS = 30_000;

/** A joined call with a live microphone and camera, on a clock that moves only when the test moves it. */
async function call() {
  const clock = new ManualClock();
  const base = createCoreTestPlatform();
  const captured: MediaStreamTrack[] = [];
  const getUserMedia = async (constraints: MediaStreamConstraints) => {
    const next = track(constraints.video ? "video" : "audio");
    captured.push(next);
    return stream([next]);
  };
  const releaseTrack = (released: MediaStreamTrack) => released.stop();
  const media = base.dependencies.createMediaClient(undefined as never);
  // What the SFU is told about each source: a mute pauses the publication so nothing is sent.
  const intents: unknown[][] = [];
  const setLocalSourceIntent = (...intent: unknown[]) => void intents.push(intent);
  const client = createSpaceClientForPlatform(
    { space: "space-1", getAccess: async () => opaqueAccessGrant("test") },
    {
      ...base,
      dependencies: {
        ...base.dependencies,
        clock: { now: () => clock.now(), setTimeout: (callback, ms) => clock.setTimeout(callback, ms), clearTimeout: (handle) => clock.clearTimeout(handle) },
        mediaDevices: { getUserMedia, getDisplayMedia: getUserMedia, enumerateDevices: async () => [], releaseTrack },
        createMediaClient: () => ({ ...media, setLocalSourceIntent }),
      },
    },
  );
  await client.join({ microphone: false, camera: false });
  await client.media.setMicrophoneEnabled(true);
  await client.media.setCameraEnabled(true);
  const microphone = captured.find((captured) => captured.kind === "audio")!;
  const camera = captured.find((captured) => captured.kind === "video")!;
  return { clock, client, microphone, camera, captured, intents };
}

it("keeps a muted microphone open past the 30 s release while asked to, sending nothing, and still releases the camera", async () => {
  const { clock, client, microphone, camera, intents } = await call();
  try {
    client.media.holdMicrophone(true);
    await client.media.setMicrophoneEnabled(false);
    await client.media.setCameraEnabled(false);
    clock.advance(IDLE_MS * 4);
    expect(microphone.readyState).toBe("live");
    expect(microphone.enabled).toBe(false);
    expect(intents).toContainEqual(["microphone", false, "user_pause"]);
    expect(client.getSnapshot().media.local.microphone.state).toBe("disabled");
    expect(camera.readyState).toBe("ended");
  } finally {
    client.dispose();
  }
});

it("releases the muted microphone within 30 s of being let go, and never captures to keep one open", async () => {
  const { clock, client, microphone, captured } = await call();
  try {
    client.media.holdMicrophone(true);
    await client.media.setMicrophoneEnabled(false);
    clock.advance(IDLE_MS * 2 + IDLE_MS / 2);
    client.media.holdMicrophone(false);
    clock.advance(IDLE_MS / 2 - 1);
    expect(microphone.readyState).toBe("live");
    clock.advance(1);
    expect(microphone.readyState).toBe("ended");
    client.media.holdMicrophone(true);
    clock.advance(IDLE_MS * 2);
    expect(microphone.readyState).toBe("ended");
    expect(captured).toHaveLength(2);
  } finally {
    client.dispose();
  }
});

it("leaves an unmuted microphone alone either way", async () => {
  const { clock, client, microphone } = await call();
  try {
    client.media.holdMicrophone(true);
    client.media.holdMicrophone(false);
    clock.advance(IDLE_MS * 2);
    expect(microphone.readyState).toBe("live");
    expect(microphone.enabled).toBe(true);
  } finally {
    client.dispose();
  }
});

it.each(["leave", "dispose"] as const)("stops a muted microphone kept open at once on %s", async (end) => {
  const { client, microphone } = await call();
  client.media.holdMicrophone(true);
  await client.media.setMicrophoneEnabled(false);
  if (end === "leave") await client.leave();
  else client.dispose();
  expect(microphone.readyState).toBe("ended");
  client.dispose();
});
