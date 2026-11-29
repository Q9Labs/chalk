import { afterEach, expect, it } from "vitest";
import { FakePeerConnection } from "../media/fake-peer-connection.test.helpers";
import { SFUClient } from "../media/sfu";
import { bootstrap, FakeTransport, FakeTrack, fakeStream, versionedPublicationID } from "../media/sfu.test.helpers";
import type { SFURemoteTrack } from "../media/types";
import { agentActivity } from "../space-client/agent-activity";
import type { Participant } from "../space-client/participant-types";
import { createNodeSpaceClient, nodeSpaceClientComposition, type NodeAudioSink, type NodeAudioSource, type NodeWebRTC, type PcmFrame } from "./node-space-client";

class FakeNodeAudioSource implements NodeAudioSource {
  readonly tracks: MediaStreamTrack[] = [];
  readonly frames: PcmFrame[] = [];
  createTrack(): MediaStreamTrack {
    const track = new FakeTrack(`node-microphone-${this.tracks.length}`, "audio") as unknown as MediaStreamTrack;
    this.tracks.push(track);
    return track;
  }
  closed = false;
  write(frame: PcmFrame): void {
    this.frames.push(frame);
  }
  close(): void {
    this.closed = true;
  }
}

class FakeNodeWebRTC implements NodeWebRTC {
  supportsCandidatePool = false;
  readonly configurations: RTCConfiguration[] = [];
  readonly peers: FakePeerConnection[] = [];
  readonly source = new FakeNodeAudioSource();
  createPeerConnection(configuration: RTCConfiguration): RTCPeerConnection {
    this.configurations.push(configuration);
    const peer = new FakePeerConnection(true);
    this.peers.push(peer);
    return peer as unknown as RTCPeerConnection;
  }
  createAudioSource(): NodeAudioSource {
    return this.source;
  }
  createAudioSink(): NodeAudioSink {
    return {
      onFrame: () => () => undefined,
      close: () => undefined,
    };
  }
}

const clients: SFUClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.stop();
});

function createNodeMedia(webrtc: FakeNodeWebRTC, options: Partial<ConstructorParameters<typeof SFUClient>[0]> = {}) {
  const transport = new FakeTransport(() => webrtc.peers.at(-1));
  const client = new SFUClient({
    bootstrap: bootstrap("connection-1"),
    participantId: "participant-1",
    transport,
    pollIntervalMs: 60000,
    unreportedVideoTileWaitMs: 0,
    peerConnectionFactory: (configuration) => webrtc.createPeerConnection(configuration),
    ...options,
  });
  clients.push(client);
  return { client, transport };
}

async function eventually(predicate: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 1000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function composeNode(webrtc: FakeNodeWebRTC) {
  return nodeSpaceClientComposition(
    {
      space: "space-1",
      getAccess: async () => {
        throw new Error("the composition test does not join");
      },
    },
    { webrtc },
  );
}

it("omits the ICE candidate pool when the Node WebRTC implementation does not support it", () => {
  const webrtc = new FakeNodeWebRTC();
  composeNode(webrtc).platform.media?.peerConnectionFactory?.({ iceServers: [], bundlePolicy: "max-bundle", iceCandidatePoolSize: 1 });
  expect(webrtc.configurations[0]).toEqual({ iceServers: [], bundlePolicy: "max-bundle" });
});

it("keeps the ICE candidate pool when the Node WebRTC implementation supports it", () => {
  const webrtc = new FakeNodeWebRTC();
  webrtc.supportsCandidatePool = true;
  composeNode(webrtc).platform.media?.peerConnectionFactory?.({ iceServers: [], bundlePolicy: "max-bundle", iceCandidatePoolSize: 1 });
  expect(webrtc.configurations[0]).toMatchObject({ iceCandidatePoolSize: 1 });
});

it("publishes nothing for a microphone-off join, then publishes the Node microphone track when enabled", async () => {
  const webrtc = new FakeNodeWebRTC();
  const { client, transport } = createNodeMedia(webrtc);
  await client.start(fakeStream());
  expect(transport.addInputs).toEqual([]);
  client.prepareLocalTrack("microphone", webrtc.source.createTrack());
  await expect(client.setLocalPublicationTarget({ operationId: "microphone-on", participantId: "participant-1", source: "microphone", enabled: true })).resolves.toEqual({ outcome: "confirmed", errorCode: null });
  expect([...transport.localPublications.values()]).toHaveLength(1);
  expect([...transport.localPublications.values()][0]).toMatchObject({ participantId: "participant-1", source: "microphone" });
});

it("gives each microphone capture a new track from the one source and ends it on release", async () => {
  const webrtc = new FakeNodeWebRTC();
  const mediaDevices = composeNode(webrtc).platform.dependencies?.mediaDevices;
  const first = (await mediaDevices!.getUserMedia({ audio: true, video: false })).getTracks()[0]!;
  mediaDevices!.releaseTrack(first);
  const second = (await mediaDevices!.getUserMedia({ audio: true, video: false })).getTracks()[0]!;
  expect(first.readyState).toBe("ended");
  expect(second).not.toBe(first);
  expect(second.readyState).toBe("live");
  expect(webrtc.source.tracks).toEqual([first, second]);
});

it("reports a remote microphone with participant, publication and source", async () => {
  const webrtc = new FakeNodeWebRTC();
  const remote: SFURemoteTrack[] = [];
  const { client, transport } = createNodeMedia(webrtc, { onRemoteTrack: (track) => remote.push(track) });
  const publicationId = versionedPublicationID("remote-connection", "0", "microphone");
  await client.start(fakeStream());
  transport.snapshot = { incarnation: 1, sequence: 1, publications: [{ participantId: "participant-2", source: "microphone", publicationId }] };
  client.refreshRemotePublications();
  await eventually(() => remote.length === 1, "remote microphone was not reported");
  expect(remote[0]).toMatchObject({ participantId: "participant-2", publicationId, source: "microphone" });
});

it("keeps unreported remote video hidden while still receiving audio", async () => {
  const webrtc = new FakeNodeWebRTC();
  const { client, transport } = createNodeMedia(webrtc, { videoTilesHiddenByDefault: true });
  await client.start(fakeStream());
  transport.snapshot = {
    incarnation: 1,
    sequence: 1,
    publications: [
      { participantId: "participant-2", source: "microphone", publicationId: versionedPublicationID("remote-connection", "0", "microphone") },
      { participantId: "participant-2", source: "camera", publicationId: versionedPublicationID("remote-connection", "1", "camera") },
    ],
  };
  client.refreshRemotePublications();
  await eventually(() => transport.addInputs.some((input) => input.tracks.some((track) => track.location === "remote" && track.trackName === "microphone")), "remote audio was not pulled");
  const pulledRemote = transport.addInputs
    .flatMap((input) => input.tracks)
    .filter((track) => track.location === "remote")
    .map((track) => track.trackName);
  expect(pulledRemote).toContain("microphone");
  expect(pulledRemote).not.toContain("camera");
});

it("composes browser-free capture, Sync, whiteboard, offline and media settings", async () => {
  const webrtc = new FakeNodeWebRTC();
  const composition = composeNode(webrtc);
  expect("window" in globalThis).toBe(false);
  expect("document" in globalThis).toBe(false);
  const offlineKey = `chalk-node-test:${crypto.randomUUID()}`;
  expect(composition.platform.whiteboardUrl).toBeNull();
  expect(composition.platform.initialCameraEnabled).toBe(false);
  expect(composition.platform.media).toMatchObject({ videoTilesHiddenByDefault: true });
  expect(composition.platform.sync?.persistence).toBe("memory");
  expect(composition.options.offlineActionsStorage).toBeDefined();
  composition.options.offlineActionsStorage?.setItem(offlineKey, "value");
  expect(composition.options.offlineActionsStorage?.getItem(offlineKey)).toBe("value");

  const mediaDevices = composition.platform.dependencies?.mediaDevices;
  expect(mediaDevices).toBeDefined();
  const stream = await mediaDevices!.getUserMedia({ audio: true, video: false });
  expect(stream.getTracks()).toEqual(webrtc.source.tracks);
  await expect(mediaDevices!.getUserMedia({ audio: false, video: true })).rejects.toMatchObject({ code: "unsupported_environment" });
  await expect(mediaDevices!.getDisplayMedia()).rejects.toMatchObject({ code: "unsupported_environment" });
  await expect(mediaDevices!.enumerateDevices()).resolves.toEqual([]);
});

it("closes the audio source with the client", () => {
  const webrtc = new FakeNodeWebRTC();
  const { client, microphone } = createNodeSpaceClient(
    {
      space: "space-1",
      getAccess: async () => {
        throw new Error("the lifecycle test does not join");
      },
    },
    { webrtc },
  );
  client.dispose();
  expect(microphone.closed).toBe(true);
});

function participant(identityKind: Participant["identityKind"], microphone: Participant["media"]["microphone"]): Participant {
  return {
    identityKind,
    participantId: "participant-1",
    displayName: "Agent",
    role: "member",
    eligibleRoles: ["member"],
    capabilities: [],
    handRaised: false,
    media: { microphone, camera: "inactive", screenShare: "inactive" },
    presence: { state: "connected", speaking: false, activeSpeaker: false },
  };
}

it("derives agent listening and speaking activity", () => {
  expect(agentActivity(participant("agent", "active"))).toBe("speaking");
  expect(agentActivity(participant("agent", "inactive"))).toBe("listening");
  expect(agentActivity(participant("agent", "unknown"))).toBe("listening");
  expect(agentActivity(participant("user", "active"))).toBeNull();
  expect(agentActivity(participant(undefined, "active"))).toBeNull();
});
