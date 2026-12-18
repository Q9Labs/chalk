import { expect, it, vi } from "vitest";
import { FakePeerConnection } from "./fake-peer-connection.test.helpers";
import { NO_CAPABILITIES } from "./sfu-limits";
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

const microphone = { participantId: "participant-2", source: "microphone" as const, publicationId: versionedPublicationID("connection-2", "2", "microphone") };
const screen = { participantId: "participant-2", source: "screen" as const, publicationId: versionedPublicationID("connection-2", "3", "screen") };

/** Names each inbound audio row's codec, as a browser does. Without it the SDK cannot judge a silent microphone. */
class OpusPeerConnection extends FakePeerConnection {
  audioTrackId = "";
  override async getStats(): Promise<RTCStatsReport> {
    const stats = new Map<string, unknown>(await super.getStats());
    stats.set("opus", { id: "opus", type: "codec", mimeType: "audio/opus", sdpFmtpLine: "usedtx=1" });
    const row = stats.get(`inbound-${this.audioTrackId}`);
    if (row) stats.set(`inbound-${this.audioTrackId}`, Object.assign(row, { kind: "audio", codecId: "opus" }));
    return stats as unknown as RTCStatsReport;
  }
}

type Subscription = "unreported" | "active" | "source_inactive";

/** A viewer who hears a teacher and watches their shared screen, after both have flowed for 10 s. */
async function watchShare(subscription: () => Subscription = () => "unreported") {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const reports = subscription() !== "unreported";
  const first = { ...bootstrap("connection-1"), capabilities: { ...NO_CAPABILITIES, subscriptionState: reports } };
  const h = createSfuHarness({ replaceMediaConnection: async () => bootstrap("connection-9"), bootstrap: first }, (autoConnect) => new OpusPeerConnection(autoConnect));
  h.transport.uniqueRemoteMids = true;
  h.transport.snapshot = { incarnation: 1, sequence: 1, publications: [microphone, screen] };
  const track = (source: string) => h.client.getSnapshot().remoteTracks.find((remote) => remote.source === source)?.track;
  if (reports) {
    h.transport.listSubscriptions = async () => {
      const mid = h.peers[0].getTransceivers().find((transceiver) => transceiver.receiver?.track === track("screen"))?.mid;
      const quiet = subscription() === "source_inactive";
      return mid ? [{ mid, sessionId: "connection-2", trackName: "screen", revision: 1, state: quiet ? "paused" : "active", ...(quiet ? { reason: "source_inactive" as const } : {}) }] : [];
    };
  }
  const started = h.client.start(fakeStream());
  await vi.advanceTimersByTimeAsync(100);
  await started;
  h.client.remotePublicationsChanged([
    { ...microphone, enabled: true },
    { ...screen, enabled: true },
  ]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.client.getSnapshot().remoteTracks).toHaveLength(2);
  const packets = { microphone: 0, screen: 0 };
  /** Runs the call for this many seconds with the named sources sending. */
  const run = async (seconds: number, ...sending: readonly ("microphone" | "screen")[]) => {
    for (let second = 0; second < seconds; second++) {
      for (const source of sending) packets[source] += 50;
      const peer = h.peers.at(-1)!;
      for (const source of ["microphone", "screen"] as const) {
        const received = track(source);
        if (!received) continue;
        if (source === "microphone") peer.audioTrackId = received.id;
        peer.inboundPackets.set(received.id, packets[source]);
      }
      await vi.advanceTimersByTimeAsync(1000);
    }
  };
  await run(10, "microphone", "screen");
  const pulls = h.transport.addInputs.length;
  return { h, run, rebuilt: () => h.peers.length > 1, repulled: () => h.transport.addInputs.length > pulls };
}

it("leaves the connection alone while a shared slide sits still for 12 s and the teacher keeps talking", async () => {
  const { run, rebuilt, repulled, h } = await watchShare();
  for (let slide = 0; slide < 3; slide++) {
    await run(12, "microphone");
    await run(10, "microphone", "screen");
  }
  expect(repulled()).toBe(false);
  expect(rebuilt()).toBe(false);
  expect(h.client.getSnapshot().receiveStalls).toEqual([]);
});

it("leaves the connection alone through a five-minute slide the SFU reports as a quiet source", async () => {
  let quietFor = 0;
  // The SFU calls a screen source inactive only after 10 s without a packet.
  const { run, rebuilt, repulled } = await watchShare(() => (quietFor > 10 ? "source_inactive" : "active"));
  for (; quietFor < 300; quietFor++) await run(1, "microphone");
  expect(repulled()).toBe(false);
  expect(rebuilt()).toBe(false);
});

it("pulls a share again, without a rebuild, when the SFU says it still sends it and nothing arrives", async () => {
  const { run, rebuilt, repulled } = await watchShare(() => "active");
  await run(120, "microphone");
  expect(repulled()).toBe(true);
  expect(rebuilt()).toBe(false);
});

it("brings the share back, without a rebuild, after the SFU refuses its first re-pull", async () => {
  const { h, run, rebuilt } = await watchShare(() => "active");
  h.transport.omittedRemoteTrackNames.add("screen");
  await run(25, "microphone");
  expect(h.client.getSnapshot().remoteTracks.map((remote) => remote.source)).toEqual(["microphone"]);
  h.transport.omittedRemoteTrackNames.delete("screen");
  await run(60, "microphone", "screen");
  expect(
    h.client
      .getSnapshot()
      .remoteTracks.map((remote) => remote.source)
      .sort(),
  ).toEqual(["microphone", "screen"]);
  expect(rebuilt()).toBe(false);
});

it("pulls the share again after the SFU rejects closing its stalled receiver", async () => {
  const { h, run, rebuilt, repulled } = await watchShare(() => "active");
  h.transport.failCloseCount = 1;
  await run(18, "microphone");
  expect(h.transport.failCloseCount).toBe(0);
  expect(repulled()).toBe(false);
  await run(40, "microphone");
  expect(repulled()).toBe(true);
  expect(rebuilt()).toBe(false);
});

it("still rebuilds the connection when the microphone and the share both go silent", async () => {
  const { run, rebuilt } = await watchShare(() => "active");
  await run(9);
  expect(rebuilt()).toBe(false);
  await run(30);
  expect(rebuilt()).toBe(true);
});

it("still recovers a silent microphone while the share keeps moving", async () => {
  const { run, rebuilt, repulled } = await watchShare(() => "active");
  await run(9, "screen");
  expect(repulled()).toBe(true);
  await run(30, "screen");
  expect(rebuilt()).toBe(true);
});

it("reports a publication quiet while no packets arrive on it, and not once they return", async () => {
  const { run, h } = await watchShare(() => "active");
  expect(h.client.getSnapshot().quietRemote).toEqual([]);
  await run(5, "screen");
  expect(h.client.getSnapshot().quietRemote).toEqual([microphone.publicationId]);
  await run(2, "microphone", "screen");
  expect(h.client.getSnapshot().quietRemote).toEqual([]);
});
