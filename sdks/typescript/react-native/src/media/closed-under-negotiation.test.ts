import { expect, it, vi } from "vitest";
import { FakeTrack, createSfuHarness, fakeStream, versionedPublicationID } from "../../../client/src/media/sfu.test.helpers";
import { NEVER, SlowPeerConnection } from "../../../client/src/media/slow-peer-connection.test.helpers";

vi.mock("react-native", () => ({ NativeModules: {}, Platform: { OS: "ios" }, AppState: { currentState: "active", addEventListener: vi.fn(() => ({ remove: vi.fn() })) } }));
vi.mock("@cloudflare/react-native-webrtc", () => ({ RTCPeerConnection: class {}, mediaDevices: {} }));
import { createSFUConnectionMediaClient } from "../space-client/create-native-space-client";

// The app uses the same media client as the browser. Its connection is replaced while it publishes the camera.
it.each([
  ["createOffer", 7, NEVER],
  ["setLocalDescription offer", 12, NEVER],
  ["setRemoteDescription answer", 17, NEVER],
  ["createOffer", 7, 400],
  ["setLocalDescription offer", 12, 400],
  ["setRemoteDescription answer", 17, 400],
])("publishes and hears on the new connection at once when the old one closes during %s", async (during, afterMs, lateMs) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const h = createSfuHarness({ replaceMediaConnection: async () => ({ connectionId: "connection-3", iceServers: [] }) }, (autoConnect) => new SlowPeerConnection(autoConnect, lateMs));
  const media = createSFUConnectionMediaClient(h.client);
  h.transport.snapshot = { incarnation: 1, sequence: 1, publications: [{ participantId: "participant-2", source: "microphone", publicationId: versionedPublicationID("connection-9", "0", "microphone") }] };
  const started = media.start(fakeStream(new FakeTrack("microphone", "audio")));
  await vi.advanceTimersByTimeAsync(1000);
  await started;
  media.prepareLocalTrack("camera", new FakeTrack("camera", "video") as unknown as MediaStreamTrack);
  const camera = media.setLocalPublicationTarget({ participantId: "participant-1", source: "camera", enabled: true, revision: 1 });
  await vi.advanceTimersByTimeAsync(afterMs);
  h.transport.localPublications.clear();
  const restarted = media.restart({ connectionId: "connection-2", iceServers: [] });
  await vi.advanceTimersByTimeAsync(100);
  expect(h.peers[0]?.cutOff).toEqual([during]);
  await vi.advanceTimersByTimeAsync(5000);
  await restarted;
  await camera;
  const published = h.transport.addInputs.filter((input) => input.connectionId === "connection-2").flatMap((input) => input.tracks.filter((track) => track.location === "local").map((track) => track.source));
  expect(published.toSorted()).toEqual(["camera", "microphone"]);
  expect(media.getSnapshot().remoteTracks.map((track) => track.participantId)).toEqual(["participant-2"]);
  expect(media.getSnapshot().connection.phase).toBe("live");
  expect(h.peers).toHaveLength(2);
});
