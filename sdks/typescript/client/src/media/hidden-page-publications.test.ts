import { expect, it, vi } from "vitest";
import { FakePeerConnection } from "./fake-peer-connection.test.helpers";
import { createSfuHarness, fakeStream, versionedPublicationID } from "./sfu.test.helpers";
import { SFUError } from "./types";

// A person listens to a class from a tab they are not looking at. Browsers keep playing its sound, so every microphone
// that opens while the tab is hidden has to be asked for then, not when the tab is shown again.
const POLL_MS = 15_000;
const microphone = (person: number) => ({ participantId: `participant-${person}`, source: "microphone" as const, publicationId: versionedPublicationID(`connection-${person}`, "0", "microphone") });
const camera = { participantId: "participant-2", source: "camera" as const, publicationId: versionedPublicationID("connection-2", "1", "camera") };

async function hiddenListener(...already: readonly (ReturnType<typeof microphone> | typeof camera)[]) {
  const page = Object.assign(new EventTarget(), { visibilityState: "hidden" as DocumentVisibilityState });
  vi.stubGlobal("document", page);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const h = createSfuHarness({ pollIntervalMs: POLL_MS }, (autoConnect) => new FakePeerConnection(autoConnect));
  h.transport.snapshot = { incarnation: 1, sequence: 1, publications: [...already] };
  const started = h.client.start(fakeStream());
  await vi.advanceTimersByTimeAsync(100);
  await started;
  await vi.advanceTimersByTimeAsync(1000);
  const publish = (...publications: readonly (ReturnType<typeof microphone> | typeof camera)[]) => {
    h.transport.snapshot = { incarnation: 1, sequence: h.transport.snapshot.sequence + 1, publications };
    h.client.remotePublicationsChanged(publications.map((publication) => ({ ...publication, enabled: true })));
  };
  const heard = () => h.client.getSnapshot().remoteTracks.map((track) => track.participantId);
  const show = () => {
    page.visibilityState = "visible";
    page.dispatchEvent(new Event("visibilitychange"));
  };
  return { ...h, publish, heard, show };
}

it("hears a microphone that opens while the tab is hidden", async () => {
  const listener = await hiddenListener();
  await vi.advanceTimersByTimeAsync(60_000);
  listener.publish(microphone(2));
  await vi.advanceTimersByTimeAsync(1000);
  expect(listener.heard()).toEqual(["participant-2"]);
});

it("hears the people already talking when it joins in a hidden tab", async () => {
  const listener = await hiddenListener(microphone(2), microphone(3));
  expect(listener.heard()).toEqual(["participant-2", "participant-3"]);
});

it("leaves a camera that is already on until the tab is shown when it joins in a hidden tab", async () => {
  const listener = await hiddenListener(microphone(2), camera);
  const sources = () => listener.client.getSnapshot().remoteTracks.map((track) => track.source);
  await vi.advanceTimersByTimeAsync(2 * POLL_MS);
  expect(sources()).toEqual(["microphone"]);
  listener.show();
  await vi.advanceTimersByTimeAsync(1000);
  expect(sources()).toEqual(["microphone", "camera"]);
});

it("retries a failed pull without waiting for the tab to be shown", async () => {
  const listener = await hiddenListener();
  listener.transport.remotePullFailures.push(...Array.from({ length: 3 }, () => new SFUError("remote pull failed", "signaling_failed", { status: 503 })));
  listener.publish(microphone(2));
  await vi.advanceTimersByTimeAsync(2 * POLL_MS);
  expect(listener.heard()).toEqual(["participant-2"]);
});

it("still skips routine polls while the tab is hidden", async () => {
  const listener = await hiddenListener(microphone(2));
  await vi.advanceTimersByTimeAsync(POLL_MS);
  const listings = listener.transport.listPublicationCalls;
  await vi.advanceTimersByTimeAsync(20 * POLL_MS);
  expect(listener.transport.listPublicationCalls).toBe(listings);
});

it("leaves a camera that opens while the tab is hidden until the tab is shown", async () => {
  const listener = await hiddenListener(microphone(2));
  const sources = () => listener.client.getSnapshot().remoteTracks.map((track) => track.source);
  listener.publish(microphone(2), camera);
  await vi.advanceTimersByTimeAsync(2 * POLL_MS);
  expect(sources()).toEqual(["microphone"]);
  listener.show();
  await vi.advanceTimersByTimeAsync(1000);
  expect(sources()).toEqual(["microphone", "camera"]);
});
