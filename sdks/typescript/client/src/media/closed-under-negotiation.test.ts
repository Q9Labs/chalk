import { expect, it, vi } from "vitest";
import { FakePeerConnection } from "./fake-peer-connection.test.helpers";
import { FakeTrack, createSfuHarness, fakeStream, versionedPublicationID } from "./sfu.test.helpers";
import { SFUError } from "./types";
import type { SFUBootstrap } from "./types";

// A call server restarts under a class. The first person back makes the API withdraw everybody else's dead microphone and
// camera, so the others start to publish again while their own new connection is on its way.
const OPERATION_MS = 5;

/** As Chrome 151 and Firefox 159 do it: a description operation takes time, and one whose connection closes meanwhile never settles. */
class SlowPeerConnection extends FakePeerConnection {
  readonly unanswered: string[] = [];
  async #browserTime<T>(name: string, run: () => Promise<T>): Promise<T> {
    if (this.closed) throw new DOMException("The connection is closed", "InvalidStateError");
    this.unanswered.push(name);
    await new Promise((resolve) => setTimeout(resolve, OPERATION_MS));
    if (this.closed) return new Promise<T>(() => {});
    this.unanswered.splice(this.unanswered.indexOf(name), 1);
    return run();
  }
  override createOffer(options?: RTCOfferOptions) {
    return this.#browserTime("createOffer", () => super.createOffer(options));
  }
  override createAnswer() {
    return this.#browserTime("createAnswer", () => super.createAnswer());
  }
  override setLocalDescription(description?: RTCSessionDescriptionInit) {
    return this.#browserTime(`setLocalDescription ${description?.type}`, () => super.setLocalDescription(description));
  }
  override setRemoteDescription(description?: RTCSessionDescriptionInit) {
    return this.#browserTime(`setRemoteDescription ${description?.type}`, () => super.setRemoteDescription(description));
  }
}

const microphone = (connectionId: string) => [{ participantId: "participant-2", source: "microphone" as const, publicationId: versionedPublicationID(connectionId, "0", "microphone") }];

/** How long after it was handed out the new connection first sends something, in ms. Gives up after a minute. */
async function firstUseOfTheNewConnection(withdrawnMsBefore: number | null): Promise<number> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  let handOut: (bootstrap: SFUBootstrap) => void = () => {};
  const h = createSfuHarness({ replaceMediaConnection: () => new Promise((resolve) => (handOut = resolve)) }, (autoConnect) => new SlowPeerConnection(autoConnect));
  h.transport.snapshot = { incarnation: 1, sequence: 1, publications: microphone("before") };
  const started = h.client.start(fakeStream(new FakeTrack("microphone", "audio")));
  await vi.advanceTimersByTimeAsync(1000);
  await started;
  // The call server is back without this connection, and the first person back has published again.
  h.transport.remotePullFailures.push(new SFUError("session gone", "signaling_failed", { status: 404, retryableConnection: true }));
  h.transport.snapshot = { incarnation: 1, sequence: 50, publications: microphone("after") };
  h.client.remotePublicationsChanged();
  await vi.advanceTimersByTimeAsync(20);
  if (withdrawnMsBefore !== null) {
    for (const publicationId of h.transport.localPublications.keys()) h.client.localPublicationWithdrawn(publicationId);
    await vi.advanceTimersByTimeAsync(withdrawnMsBefore);
  }
  handOut({ connectionId: "connection-2", iceServers: [] });
  const handedOutAt = Date.now();
  const used = () => h.transport.addInputs.some((input) => input.connectionId === "connection-2");
  while (!used() && Date.now() - handedOutAt < 60_000) await vi.advanceTimersByTimeAsync(10);
  return Date.now() - handedOutAt;
}

it("uses the new connection at once when nothing runs on the old one", async () => {
  expect(await firstUseOfTheNewConnection(null)).toBeLessThan(100);
});

it.each([
  [2, "createOffer"],
  [12, "setLocalDescription"],
  [17, "setRemoteDescription"],
])("uses the new connection at once when the old one closes %i ms into publishing again, during %s", async (ms) => {
  expect(await firstUseOfTheNewConnection(ms)).toBeLessThan(100);
});
