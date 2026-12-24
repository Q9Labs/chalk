import { afterEach, expect, it, vi } from "vitest";
import { mediaBootstrap } from "../access/media-bootstrap";
import { bindConnectionMediaClient } from "../connection/production";
import { stream } from "../space-client/capture.test.helpers";
import { createCoreTestPlatform, opaqueAccessGrant } from "../space-client/core.test.helpers";
import { createSpaceClientForPlatform } from "../space-client/space-client";
import { FakePeerConnection } from "./fake-peer-connection.test.helpers";
import { NO_CAPABILITIES } from "./sfu-limits";
import { FakeTrack, bootstrap, createSfuHarness, versionedPublicationID } from "./sfu.test.helpers";
import { parseSFUPublicationID } from "./tracks";

// A browser may close a page's connection by itself. Chromium closes every one when the computer goes to sleep, and the page
// hears a single signalingstatechange with everything already closed. A close() the page calls fires nothing at all.
class BrowserPeerConnection extends FakePeerConnection {
  offersHang = false;
  override createOffer(options?: RTCOfferOptions): Promise<RTCSessionDescriptionInit> {
    const offer = super.createOffer(options);
    return this.offersHang ? new Promise(() => {}) : offer;
  }
  closeByBrowser(event: boolean): void {
    for (const transceiver of this.getTransceivers()) transceiver.direction = "stopped";
    this.connectionState = "closed";
    this.iceConnectionState = "closed";
    this.signalingState = "closed";
    if (event) this.dispatchEvent(new Event("signalingstatechange"));
  }
}

const OTHERS = (["microphone", "camera"] as const).map((source, mid) => ({ participantId: "participant-2", source, publicationId: versionedPublicationID("connection-9", String(mid), source) }));
const liveOn = (connection: string) => ({ status: "live", connections: 1, sent: [`camera on ${connection}`, `microphone on ${connection}`], received: ["camera", "microphone"] });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** The real space client, its recovery and the real media client in a live call: this person and one other, both with sound and picture. */
async function liveCall(iceRestart = false) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
  let access: Parameters<ReturnType<typeof createCoreTestPlatform>["dependencies"]["createMediaClient"]>[0] | undefined;
  const replaceMediaConnection = async (observed: string) => mediaBootstrap(await access!.replaceMediaConnection!(observed));
  const h = createSfuHarness({ bootstrap: { ...bootstrap("connection-1"), capabilities: { ...NO_CAPABILITIES, iceRestart } }, replaceMediaConnection }, (autoConnect) => new BrowserPeerConnection(autoConnect));
  h.transport.uniqueRemoteMids = true;
  h.transport.snapshot = { incarnation: 1, sequence: 1, publications: OTHERS };
  const media = bindConnectionMediaClient(h.client, (input) => h.client.restart("provider" in input ? mediaBootstrap(input) : input));
  const platform = createCoreTestPlatform();
  // Sync tells everybody what the server has.
  const addTracks = h.transport.addTracks.bind(h.transport);
  h.transport.addTracks = async (input) => {
    const added = await addTracks(input);
    const items = [...h.transport.localPublications.values()].map((publication) => ({ ...publication, enabled: true }));
    platform.emitSync({ ...platform.sync.getSnapshot(), participantId: "participant-1", media: { projectionId: "media", sequence: 0, items } });
    return added;
  };
  const network = { up: true, grants: 0 };
  const getAccess = async () => {
    if (!network.up) throw new TypeError("Failed to fetch");
    network.grants += 1;
    // The server ends what the old connection published once a new one replaces it.
    h.transport.localPublications.clear();
    return opaqueAccessGrant(network.grants, String(network.grants), `connection-${network.grants}`);
  };
  const tracks = [new FakeTrack("microphone", "audio"), new FakeTrack("camera", "video")] as unknown as MediaStreamTrack[];
  const client = createSpaceClientForPlatform(
    { space: "space-1", getAccess },
    {
      ...platform,
      dependencies: {
        ...platform.dependencies,
        clock: { now: () => Date.now(), setTimeout: (callback, ms) => setTimeout(callback, ms), clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
        mediaDevices: { getUserMedia: async () => stream(tracks), getDisplayMedia: async () => stream([]), enumerateDevices: async () => [], releaseTrack: (released) => released.stop() },
        createMediaClient: (input) => {
          access = input;
          return media;
        },
        // Today's Sync says why a source is off, and its own link did not drop for long.
        createSyncClient: () => ({ ...platform.sync, offReasonNegotiated: () => true, link: { proof: () => null, longSince: () => false } }),
      },
    },
  );
  const statuses: string[] = [];
  client.subscribe(() => {
    const { status } = client.getSnapshot().connection;
    if (statuses.at(-1) !== status) statuses.push(status);
  });
  const joined = client.join({ microphone: true, camera: true });
  await vi.advanceTimersByTimeAsync(2000);
  await joined;
  /** What the others get from this person, and what this person gets from them. */
  const flowing = () => ({
    status: client.getSnapshot().connection.status,
    connections: h.peers.filter((peer) => peer.connectionState === "connected").length,
    sent: [...h.transport.localPublications.values()].map(({ source, publicationId }) => `${source} on ${parseSFUPublicationID(publicationId).connectionId}`).toSorted(),
    received: media
      .getSnapshot()
      .remoteTracks.map(({ source }) => source)
      .toSorted(),
  });
  return { ...h, client, media, network, statuses, flowing };
}

it.each([
  ["and says so", true],
  ["without a word", false],
])("has sound and picture back when the browser closes the connection %s", async (_name, event) => {
  const call = await liveCall();
  expect(call.flowing()).toEqual(liveOn("connection-1"));
  call.peers[0]!.closeByBrowser(event);
  await vi.advanceTimersByTimeAsync(3000);
  expect(call.flowing()).toEqual(liveOn("connection-2"));
  expect(call.statuses.slice(-2)).toEqual(["reconnecting", "live"]);

  // The computer may sleep as often as it likes, and nothing goes on asking afterwards.
  call.peers[1]!.closeByBrowser(event);
  await vi.advanceTimersByTimeAsync(3000);
  expect(call.flowing()).toEqual(liveOn("connection-3"));
  await vi.advanceTimersByTimeAsync(120_000);
  expect(call.flowing()).toEqual(liveOn("connection-3"));
  expect(call.network.grants).toBe(3);
  expect(call.peers).toHaveLength(3);
  call.client.dispose();
});

it("opens one connection, not two, when a page that was hidden for long comes back to a closed one", async () => {
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("document", page);
  const call = await liveCall();
  const show = (visibilityState: string) => {
    page.visibilityState = visibilityState;
    page.dispatchEvent(new Event("visibilitychange"));
  };
  show("hidden");
  vi.setSystemTime(Date.now() + 30_000);
  call.peers[0]!.closeByBrowser(true);
  show("visible");
  await vi.advanceTimersByTimeAsync(3000);
  expect(call.flowing()).toEqual(liveOn("connection-2"));
  await vi.advanceTimersByTimeAsync(120_000);
  expect(call.peers).toHaveLength(2);
  call.client.dispose();
});

it("keeps trying while the woken computer has no network yet", async () => {
  const call = await liveCall();
  call.network.up = false;
  call.peers[0]!.closeByBrowser(true);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(call.flowing()).toMatchObject({ status: "reconnecting", connections: 0 });
  call.network.up = true;
  await vi.advanceTimersByTimeAsync(35_000);
  expect(call.flowing()).toEqual(liveOn("connection-2"));
  call.client.dispose();
});

it("does not wait for an ICE restart that was running on the closed connection", async () => {
  const call = await liveCall(true);
  const [peer] = call.peers;
  peer!.offersHang = true;
  peer!.setStates("disconnected", "failed");
  await vi.advanceTimersByTimeAsync(100);
  expect(call.media.getSnapshot().connection.phase).toBe("recovering");
  peer!.closeByBrowser(true);
  await vi.advanceTimersByTimeAsync(2000);
  expect(call.network.grants).toBe(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(call.flowing()).toMatchObject({ status: "live", connections: 1, received: ["camera", "microphone"] });
  call.client.dispose();
});

it("keeps a muted microphone off on the new connection", async () => {
  const call = await liveCall();
  call.media.setLocalSourceIntent?.("microphone", false, "user_pause");
  await call.media.setLocalPublicationTarget({ participantId: "participant-1", source: "microphone", enabled: false, revision: 1 });
  call.peers[0]!.closeByBrowser(true);
  await vi.advanceTimersByTimeAsync(3000);
  expect(call.flowing()).toEqual({ ...liveOn("connection-2"), sent: ["camera on connection-2"] });
  call.client.dispose();
});

it("opens nothing new when the person leaves", async () => {
  const call = await liveCall();
  void call.client.leave();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(call.peers.map((peer) => peer.connectionState)).toEqual(["closed"]);
  expect(call.network.grants).toBe(1);
  call.client.dispose();
});
