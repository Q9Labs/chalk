import { expect, it, vi } from "vitest";
import { FakePeerConnection } from "./fake-peer-connection.test.helpers";
import { bootstrap, createSfuHarness, fakeStream, versionedPublicationID } from "./sfu.test.helpers";

const camera = { participantId: "participant-2", source: "camera" as const, publicationId: versionedPublicationID("connection-2", "1", "camera") };

// A receiver stalls because the other Participant's connection died, while Sync still advertises the publication. The SFU answers
// the re-pull with track_not_found: the publisher is gone, so this client's own healthy connection must not be rebuilt for it.
async function stallOnGonePublisher(trackError: string | null) {
  const replaceMediaConnection = async () => bootstrap("connection-9");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const h = createSfuHarness({ replaceMediaConnection }, (autoConnect) => new FakePeerConnection(autoConnect));
  h.transport.snapshot = { incarnation: 1, sequence: 1, publications: [camera] };
  const started = h.client.start(fakeStream());
  await vi.advanceTimersByTimeAsync(100);
  await started;
  h.client.remotePublicationsChanged([{ ...camera, enabled: true }]);
  await vi.advanceTimersByTimeAsync(100);
  expect(h.client.getSnapshot().remoteTracks).toHaveLength(1);
  const trackId = h.client.getSnapshot().remoteTracks[0].track.id;
  const peer = h.peers[0];
  for (let packets = 1; packets <= 10; packets++) {
    peer.inboundPackets.set(trackId, packets * 50);
    await vi.advanceTimersByTimeAsync(1000);
  }
  if (trackError) h.transport.failedRemoteTrackNames.set("camera", trackError);
  else h.transport.omittedRemoteTrackNames.add("camera");
  const pullsBefore = h.transport.addInputs.length;
  await vi.advanceTimersByTimeAsync(60_000);
  // A rebuild opens a new peer connection, so a second peer is the observable sign of a replaced connection.
  return { h, rebuilt: h.peers.length > 1, repulled: h.transport.addInputs.length > pullsBefore };
}

it("keeps its own connection when the stalled publication's publisher is gone", async () => {
  const { rebuilt, repulled } = await stallOnGonePublisher("track_not_found");
  expect(repulled).toBe(true);
  expect(rebuilt).toBe(false);
});

it("keeps the gone publication quiet through later Sync projections that still advertise it", async () => {
  const { h } = await stallOnGonePublisher("track_not_found");
  h.client.remotePublicationsChanged([{ ...camera, enabled: true }]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.peers).toHaveLength(1);
});

it("still rebuilds its connection when the SFU accepts nothing and names no reason", async () => {
  const { rebuilt, repulled } = await stallOnGonePublisher(null);
  expect(repulled).toBe(true);
  expect(rebuilt).toBe(true);
});

it("receives the publisher's next publication once it reconnects", async () => {
  const { h } = await stallOnGonePublisher("track_not_found");
  const republished = { ...camera, publicationId: versionedPublicationID("connection-3", "1", "camera-2") };
  h.transport.snapshot = { incarnation: 1, sequence: 2, publications: [republished] };
  h.client.remotePublicationsChanged([{ ...republished, enabled: true }]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(h.client.getSnapshot().remoteTracks.map((track) => track.publicationId)).toEqual([republished.publicationId]);
  expect(h.peers).toHaveLength(1);
});

it("still watches a publication whose first pull found it not yet published", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const h = createSfuHarness({ replaceMediaConnection: async () => bootstrap("connection-9") }, (autoConnect) => new FakePeerConnection(autoConnect));
  h.transport.snapshot = { incarnation: 1, sequence: 1, publications: [camera] };
  h.transport.failedRemoteTrackNames.set("camera", "track_not_found");
  const started = h.client.start(fakeStream());
  await vi.advanceTimersByTimeAsync(100);
  await started;
  h.client.remotePublicationsChanged([{ ...camera, enabled: true }]);
  await vi.advanceTimersByTimeAsync(100);
  expect(h.client.getSnapshot().remoteTracks).toHaveLength(0);
  h.transport.failedRemoteTrackNames.delete("camera");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.client.getSnapshot().remoteTracks).toHaveLength(1);
  const trackId = h.client.getSnapshot().remoteTracks[0].track.id;
  for (let packets = 1; packets <= 10; packets++) {
    h.peers[0].inboundPackets.set(trackId, packets * 50);
    await vi.advanceTimersByTimeAsync(1000);
  }
  const pullsBefore = h.transport.addInputs.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.transport.addInputs.length).toBeGreaterThan(pullsBefore);
});
