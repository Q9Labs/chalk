import { afterEach, expect, it, vi } from "vitest";
import { FakePeerConnection } from "../../../client/src/media/fake-peer-connection.test.helpers";
import { FakeTrack, createSfuHarness, fakeStream, versionedPublicationID } from "../../../client/src/media/sfu.test.helpers";
import { ownerId, peerId, recordingClient, recoverSocket, settle, stateWithPeer, wireSnapshot } from "../../../client/tests/helpers/sync-v1";

vi.mock("react-native", () => ({ NativeModules: {}, Platform: { OS: "ios" }, AppState: { currentState: "active", addEventListener: vi.fn(() => ({ remove: vi.fn() })) } }));
vi.mock("@cloudflare/react-native-webrtc", () => ({ RTCPeerConnection: class {}, mediaDevices: {} }));
import { createSFUConnectionMediaClient } from "../space-client/create-native-space-client";

const PROJECTION = "018f2f65-2a77-7a44-8e9a-5b0b6f8d4c24";
const PEER_MICROPHONE = { participantId: peerId, source: "microphone", publicationId: versionedPublicationID("connection-9", "0", "microphone") } as const;
const PEER_CAMERA = { participantId: peerId, source: "camera", publicationId: versionedPublicationID("connection-9", "1", "camera") } as const;
/** The media client lists the call by itself only this often, so what a test sees sooner came from Sync. */
const REGULAR_CHECK_MS = 15_000;
const AT_ONCE_MS = 200;

afterEach(() => {
  vi.useRealTimers();
});

/** A phone in a call with one other person: the real Sync client and the real media client, joined the way the app joins them. */
async function phoneInACall() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const h = createSfuHarness({ pollIntervalMs: REGULAR_CHECK_MS }, (autoConnect) => new FakePeerConnection(autoConnect));
  const media = createSFUConnectionMediaClient(h.client);
  const sync = recordingClient({ mediaPlane: media });
  const initial = stateWithPeer("collaborator");
  const snapshot = await wireSnapshot(initial);
  await sync.client.start();
  const socket = sync.sockets[0]!;
  socket.open();
  await settle();
  await recoverSocket(sync.client, socket, { ...initial, stateDigest: snapshot.state_digest }, snapshot, "snapshot");
  let presenceSequence = 0;
  let mediaSequence = 0;
  const pass = async (milliseconds: number) => {
    await settle();
    await vi.advanceTimersByTimeAsync(milliseconds);
  };
  const presence = (state: "connected" | "disconnected") => socket.receive({ type: "projection_event", stream: "presence", projection_id: PROJECTION, sequence: ++presenceSequence, item: { participant_id: peerId, state, speaking: false, active_speaker: false } });
  const publication = (participantId: string, source: "microphone" | "camera", publicationId: string | null, enabled = publicationId !== null) =>
    socket.receive({ type: "projection_event", stream: "media", projection_id: PROJECTION, sequence: ++mediaSequence, item: { participant_id: participantId, source, enabled, publication_id: publicationId } });
  const list = (...publications: readonly (typeof PEER_MICROPHONE | typeof PEER_CAMERA)[]) => {
    h.transport.snapshot = { incarnation: 1, sequence: h.transport.snapshot.sequence + 1, publications };
  };
  presence("connected");
  publication(peerId, "microphone", PEER_MICROPHONE.publicationId);
  list(PEER_MICROPHONE);
  const started = media.start(fakeStream(new FakeTrack("microphone", "audio")));
  await pass(1000);
  await started;
  const heard = () => media.getSnapshot().remoteTracks.map((track) => track.source);
  expect(heard()).toEqual(["microphone"]);
  return { ...h, media, pass, presence, publication, list, heard };
}

it("lets go of somebody who left as soon as Sync says so", async () => {
  const phone = await phoneInACall();
  phone.list();
  phone.publication(peerId, "microphone", null);
  phone.presence("disconnected");
  await phone.pass(AT_ONCE_MS);
  expect(phone.heard()).toEqual([]);
});

it("shows a camera as soon as Sync says it is on", async () => {
  const phone = await phoneInACall();
  phone.list(PEER_MICROPHONE, PEER_CAMERA);
  phone.publication(peerId, "camera", PEER_CAMERA.publicationId);
  await phone.pass(AT_ONCE_MS);
  expect(phone.heard().toSorted()).toEqual(["camera", "microphone"]);
});

it("asks again for a camera it could not get as soon as Sync says it is back", async () => {
  const phone = await phoneInACall();
  phone.publication(peerId, "camera", PEER_CAMERA.publicationId);
  phone.list(PEER_MICROPHONE, PEER_CAMERA);
  phone.transport.failedRemoteTrackNames.set("camera", "track_not_found");
  await phone.pass(REGULAR_CHECK_MS);
  phone.publication(peerId, "camera", PEER_CAMERA.publicationId, false);
  await phone.pass(AT_ONCE_MS);
  expect(phone.heard()).toEqual(["microphone"]);

  phone.transport.failedRemoteTrackNames.clear();
  phone.publication(peerId, "camera", PEER_CAMERA.publicationId);
  await phone.pass(AT_ONCE_MS);
  expect(phone.heard().toSorted()).toEqual(["camera", "microphone"]);
});

it("sends its microphone again as soon as Sync says the call no longer has it", async () => {
  const phone = await phoneInACall();
  const own = phone.media.getSnapshot().localTracks[0]!.publicationId!;
  const sent = phone.transport.addInputs.length;
  phone.publication(ownerId, "microphone", own);
  await phone.pass(0);
  phone.transport.localPublications.clear();
  phone.publication(ownerId, "microphone", null);
  await phone.pass(AT_ONCE_MS);
  expect(phone.transport.addInputs.slice(sent).flatMap((input) => input.tracks.map((track) => track.source))).toEqual(["microphone"]);
});

// The repair of a picture that stands still watches only what Sync says should arrive.
it("asks again for a camera whose picture stopped arriving", async () => {
  const phone = await phoneInACall();
  phone.list(PEER_MICROPHONE, PEER_CAMERA);
  phone.publication(peerId, "camera", PEER_CAMERA.publicationId);
  await phone.pass(REGULAR_CHECK_MS);
  const camera = phone.media.getSnapshot().remoteTracks.find((track) => track.source === "camera")!;
  for (let second = 1; second <= 10; second++) {
    phone.peers[0]!.inboundPackets.set(camera.track.id, second * 50);
    await phone.pass(1000);
  }
  const asked = phone.transport.addInputs.length;
  await phone.pass(REGULAR_CHECK_MS);
  expect(phone.transport.addInputs.slice(asked).flatMap((input) => input.tracks.map((track) => track.trackName))).toEqual(["camera"]);
});
