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

async function classOfThree(lateMs = NEVER) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  let handOut: (bootstrap: SFUBootstrap) => void = () => {};
  const errors: unknown[] = [];
  const replaceMediaConnection = vi.fn(() => new Promise<SFUBootstrap>((resolve) => (handOut = resolve)));
  const h = createSfuHarness({ replaceMediaConnection, onError: (error) => errors.push(error) }, (autoConnect) => new SlowPeerConnection(autoConnect, lateMs));
  h.transport.uniqueRemoteMids = true;
  h.transport.snapshot = { incarnation: 1, sequence: 1, publications: others("before", 2, 3) };
  const started = h.client.start(fakeStream(new FakeTrack("microphone", "audio"), new FakeTrack("camera", "video")));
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
    expect(replaceMediaConnection).toHaveBeenCalledTimes(1);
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
    handOut({ connectionId: "connection-2", iceServers: [] });
  };
  return { ...h, errors, everybodyIsBack, restart, withdrawMine, used, giveNewConnection };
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
  expect(h.errors.filter((error) => error instanceof SFUError && error.code !== "signaling_failed")).toEqual([]);
});

it.each(MOMENTS)("ignores what the browser answers late, %i ms into publishing again, to %s on the closed connection", async (ms) => {
  const h = await withdrawnShortlyBefore(ms, LATE_MS);
  await vi.advanceTimersByTimeAsync(LATE_MS + 60_000);
  h.everybodyIsBack();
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
});
