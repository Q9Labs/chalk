import { expect, it, vi } from "vitest";
import { FakeTrack, createSfuHarness, fakeStream, versionedPublicationID } from "./sfu.test.helpers";
import { NEVER, OPERATION_MS, SlowPeerConnection } from "./slow-peer-connection.test.helpers";
import { SFUError } from "./types";
import type { SFUBootstrap, SFUTracksResponse } from "./types";

// A call server restarts under a class. The first person back makes the API withdraw everybody else's dead microphone and
// camera, so the others start to publish again while their own new connection is on its way.
const LATE_MS = 400;

const gone = () => new SFUError("session gone", "signaling_failed", { status: 404, retryableConnection: true });
const others = (connectionId: string, ...people: readonly number[]) => people.flatMap((person) => (["microphone", "camera"] as const).map((source, mid) => ({ participantId: `participant-${person}`, source, publicationId: versionedPublicationID(`${connectionId}-${person}`, String(mid), source) })));

async function classOfThree(lateMs = NEVER, muteInPlace = false) {
  const bootstrap = (connectionId: string): SFUBootstrap => ({ connectionId, iceServers: [], capabilities: { iceRestart: false, pullPublished: false, subscriptionState: false, muteInPlace } });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  let handOut: (bootstrap: SFUBootstrap) => void = () => {};
  const errors: unknown[] = [];
  let replacements = 0;
  const replaceMediaConnection = () => {
    replacements += 1;
    return new Promise<SFUBootstrap>((resolve) => (handOut = resolve));
  };
  const h = createSfuHarness({ bootstrap: bootstrap("connection-1"), replaceMediaConnection, onError: (error) => errors.push(error) }, (autoConnect) => new SlowPeerConnection(autoConnect, lateMs));
  h.transport.uniqueRemoteMids = true;
  h.transport.snapshot = { incarnation: 1, sequence: 1, publications: others("before", 2, 3) };
  const microphone = new FakeTrack("microphone", "audio");
  const started = h.client.start(fakeStream(microphone, new FakeTrack("camera", "video")));
  await vi.advanceTimersByTimeAsync(1000);
  await started;
  const used = () => h.transport.addInputs.filter((input) => input.connectionId === "connection-2");
  const published = () => used().flatMap((input) => input.tracks.filter((track) => track.location === "local").map((track) => track.source));
  /** The new connection carries this person's own microphone and camera, each once, and both other people's. */
  const everybodyIsBack = () => {
    const snapshot = h.client.getSnapshot();
    expect(snapshot.connection.phase).toBe("live");
    expect(snapshot.failure).toBeNull();
    expect(published().toSorted()).toEqual(["camera", "microphone"]);
    expect(snapshot.localTracks.map((track) => track.source).toSorted()).toEqual(["camera", "microphone"]);
    expect(snapshot.remoteTracks.map((track) => `${track.participantId} ${track.source}`).toSorted()).toEqual(["participant-2 camera", "participant-2 microphone", "participant-3 camera", "participant-3 microphone"]);
    expect(snapshot.remoteTracks.every((track) => track.track.readyState === "live" && h.transport.snapshot.publications.some((publication) => publication.publicationId === track.publicationId))).toBe(true);
    expect(h.peers).toHaveLength(2);
    expect(replacements).toBe(1);
    expect(h.transport.addInputs.at(-1)?.connectionId).toBe("connection-2");
  };
  /** The call server is back without this connection, and the others have published again. */
  const restart = () => {
    h.transport.snapshot = { incarnation: 1, sequence: 50, publications: others("after", 2, 3) };
  };
  const withdrawMine = () => {
    for (const publicationId of [...h.transport.localPublications.keys()]) {
      h.transport.localPublications.delete(publicationId);
      h.client.localPublicationWithdrawn(publicationId);
    }
  };
  /** The server gives out the new connection and ends what the old one published. */
  const giveNewConnection = () => {
    h.transport.localPublications.clear();
    handOut(bootstrap("connection-2"));
  };
  /** What the app was told, apart from the requests the dead connection was refused. */
  const otherErrors = () => errors.filter((error) => !(error instanceof SFUError && error.code === "signaling_failed"));
  return { ...h, microphone, otherErrors, everybodyIsBack, restart, withdrawMine, used, giveNewConnection };
}

/** The page's pull finds the session gone, and its microphone and camera are withdrawn `ms` before the new connection is there. */
async function withdrawnShortlyBefore(ms: number, lateMs = NEVER) {
  const h = await classOfThree(lateMs);
  h.transport.remotePullFailures.push(gone());
  h.restart();
  h.client.remotePublicationsChanged();
  await vi.advanceTimersByTimeAsync(20);
  h.withdrawMine();
  await vi.advanceTimersByTimeAsync(ms);
  h.giveNewConnection();
  return h;
}

const MOMENTS: readonly (readonly [number, string])[] = [
  [2, "createOffer"],
  [12, "setLocalDescription offer"],
  [17, "setRemoteDescription answer"],
];

it.each(MOMENTS)("uses the new connection at once when the old one closes %i ms into publishing again, during %s", async (ms, during) => {
  const h = await withdrawnShortlyBefore(ms);
  await vi.advanceTimersByTimeAsync(100);
  expect(h.peers[0]?.cutOff).toEqual([during]);
  expect(h.used().length).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(1000);
  h.everybodyIsBack();
  expect(h.otherErrors()).toEqual([]);
});

it.each(MOMENTS)("ignores what the browser answers late, %i ms into publishing again, to %s on the closed connection", async (ms) => {
  const h = await withdrawnShortlyBefore(ms, LATE_MS);
  await vi.advanceTimersByTimeAsync(LATE_MS + 60_000);
  h.everybodyIsBack();
  expect(h.otherErrors()).toEqual([]);
});

it.each([
  [2, "setRemoteDescription offer"],
  [7, "createAnswer"],
  [12, "setLocalDescription answer"],
])("uses the new connection at once when the old one closes %i ms into answering the call server, during %s", async (ms, during) => {
  const h = await classOfThree();
  h.transport.immediateRenegotiation = true;
  h.restart();
  h.client.remotePublicationsChanged();
  // Reading the size of the next offer takes the first 5 ms.
  await vi.advanceTimersByTimeAsync(OPERATION_MS + ms);
  h.transport.localPublications.clear();
  void h.client.restart({ bootstrap: { connectionId: "connection-2", iceServers: [] } });
  await vi.advanceTimersByTimeAsync(100);
  expect(h.peers[0]?.cutOff).toEqual([during]);
  expect(h.used().length).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.client.getSnapshot().remoteTracks).toHaveLength(4);
  expect(h.client.getSnapshot().connection.phase).toBe("live");
});

it.each<readonly [string, () => SFUTracksResponse]>([
  ["accepted", () => ({ sessionDescription: { type: "answer", sdp: "late" }, tracks: [] })],
  [
    "gone",
    () => {
      throw gone();
    },
  ],
  [
    "out of time",
    () => {
      throw new SFUError("Chalk SFU signaling timed out", "signaling_timeout");
    },
  ],
])("ignores the server's late answer to a publish on the closed connection: %s", async (_name, answer) => {
  const h = await classOfThree();
  const addTracks = h.transport.addTracks.bind(h.transport);
  let answerLate = () => {};
  h.transport.addTracks = async (input) => {
    if (input.connectionId === "connection-2" || input.tracks.some((track) => track.location === "remote")) return addTracks(input);
    await new Promise<void>((resolve) => (answerLate = resolve));
    return answer();
  };
  h.transport.remotePullFailures.push(gone());
  h.restart();
  h.client.remotePublicationsChanged();
  await vi.advanceTimersByTimeAsync(20);
  h.withdrawMine();
  await vi.advanceTimersByTimeAsync(100);
  h.giveNewConnection();
  await vi.advanceTimersByTimeAsync(1000);
  h.everybodyIsBack();
  answerLate();
  await vi.advanceTimersByTimeAsync(60_000);
  h.everybodyIsBack();
  expect(h.otherErrors()).toEqual([]);
});

it("goes on with the new connection when the publish itself asked for it", async () => {
  const h = await classOfThree();
  h.transport.nextLocalPublishFailure = gone();
  h.restart();
  h.withdrawMine();
  await vi.advanceTimersByTimeAsync(100);
  h.client.remotePublicationsChanged();
  await vi.advanceTimersByTimeAsync(20);
  h.giveNewConnection();
  await vi.advanceTimersByTimeAsync(1000);
  h.everybodyIsBack();
  expect(h.otherErrors()).toEqual([]);
});

type ClassOfThree = Awaited<ReturnType<typeof classOfThree>>;
/** The microphone as the call server and the page have it, after a swap. */
const microphone = (h: ClassOfThree) => ({
  requests: h.used().flatMap((input) => input.tracks.filter((track) => track.source === "microphone")).length,
  published: [...h.transport.localPublications.values()].filter((publication) => publication.source === "microphone").length,
  senders: h.peers.map((peer) => (peer.closed ? 0 : peer.getSenders().filter((sender) => sender.track === (h.microphone as unknown)).length)),
  on: h.client.getSnapshot().localTracks.some((track) => track.source === "microphone" && track.enabled),
  capturing: h.microphone.enabled,
});
const turnMicrophone = (h: ClassOfThree, enabled: boolean) => h.client.setLocalPublicationTarget({ operationId: `microphone-${enabled}-${Date.now()}`, participantId: "participant-1", source: "microphone", enabled });

/** Muted, then the call server restarts. The person taps `tapAt` ms after the page starts to work on its dead connection. */
async function mutedDuringRestart(tapAt: number, muteInPlace: boolean) {
  const h = await classOfThree(NEVER, muteInPlace);
  const muted = turnMicrophone(h, false);
  await vi.advanceTimersByTimeAsync(100);
  await muted;
  h.transport.remotePullFailures.push(gone());
  h.restart();
  h.client.remotePublicationsChanged();
  await vi.advanceTimersByTimeAsync(tapAt);
  return h;
}
const TAPS = [
  { when: "while the page still works on the closed connection", tapAt: 1, muteInPlace: false },
  { when: "while the page still works on the closed connection, where the mute is parked", tapAt: 1, muteInPlace: true },
  { when: "while the page waits for the new connection", tapAt: 30, muteInPlace: false },
  { when: "while the page waits for the new connection, where the mute was parked", tapAt: 30, muteInPlace: true },
] as const;

it.each(TAPS)("sends nothing of somebody who unmutes and mutes again $when", async ({ tapAt, muteInPlace }) => {
  const h = await mutedDuringRestart(tapAt, muteInPlace);
  const unmute = turnMicrophone(h, true);
  await vi.advanceTimersByTimeAsync(1);
  const mute = turnMicrophone(h, false);
  await vi.advanceTimersByTimeAsync(50);
  h.giveNewConnection();
  await vi.advanceTimersByTimeAsync(5000);
  expect(microphone(h)).toEqual({ requests: 0, published: 0, senders: [0, 0], on: false, capturing: false });
  await expect(unmute).resolves.toEqual({ outcome: "satisfied", errorCode: null });
  await expect(mute).resolves.toMatchObject({ errorCode: null });
  expect(h.otherErrors()).toEqual([]);
});

it.each(TAPS)("publishes the microphone once, on the new connection only, for somebody who unmutes $when", async ({ tapAt, muteInPlace }) => {
  const h = await mutedDuringRestart(tapAt, muteInPlace);
  const unmute = turnMicrophone(h, true);
  await vi.advanceTimersByTimeAsync(50);
  h.giveNewConnection();
  await vi.advanceTimersByTimeAsync(5000);
  await expect(unmute).resolves.toMatchObject({ errorCode: null });
  expect(microphone(h)).toEqual({ requests: 1, published: 1, senders: [0, 1], on: true, capturing: true });
  h.everybodyIsBack();
  expect(h.otherErrors()).toEqual([]);
});
