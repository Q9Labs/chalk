import { expect, it, vi } from "vitest";
import { FakePeerConnection } from "./fake-peer-connection.test.helpers";
import { watchBrowserNetwork } from "./network-change";
import { bootstrap, createSfuHarness, fakeStream } from "./sfu.test.helpers";
import { NETWORK_CHANGE_SETTLE_MS, NO_CAPABILITIES } from "./sfu-limits";
import { SFUError } from "./types";

function browser(type?: string) {
  const page = new EventTarget();
  const connection = Object.assign(new EventTarget(), { type });
  const navigator = { onLine: true, connection };
  vi.stubGlobal("window", page);
  vi.stubGlobal("navigator", navigator);
  vi.useFakeTimers();
  const changes: number[] = [];
  const stop = watchBrowserNetwork(() => changes.push(Date.now()));
  return { page, connection, navigator, changes, stop };
}

it("reports one change once a burst of network events settles", () => {
  const b = browser();
  b.page.dispatchEvent(new Event("online"));
  vi.advanceTimersByTime(NETWORK_CHANGE_SETTLE_MS - 1);
  b.page.dispatchEvent(new Event("online"));
  vi.advanceTimersByTime(NETWORK_CHANGE_SETTLE_MS - 1);
  expect(b.changes).toHaveLength(0);
  vi.advanceTimersByTime(1);
  expect(b.changes).toHaveLength(1);
});

it("reports a new connection type but not a new bandwidth estimate", () => {
  const b = browser("wifi");
  b.connection.dispatchEvent(new Event("change"));
  vi.advanceTimersByTime(NETWORK_CHANGE_SETTLE_MS);
  expect(b.changes).toHaveLength(0);
  b.connection.type = "cellular";
  b.connection.dispatchEvent(new Event("change"));
  vi.advanceTimersByTime(NETWORK_CHANGE_SETTLE_MS);
  expect(b.changes).toHaveLength(1);
});

it("waits for the device to be online, and stops listening when asked", () => {
  const b = browser();
  b.page.dispatchEvent(new Event("online"));
  b.navigator.onLine = false;
  vi.advanceTimersByTime(NETWORK_CHANGE_SETTLE_MS);
  expect(b.changes).toHaveLength(0);
  b.navigator.onLine = true;
  b.stop();
  b.page.dispatchEvent(new Event("online"));
  vi.advanceTimersByTime(NETWORK_CHANGE_SETTLE_MS);
  expect(b.changes).toHaveLength(0);
});

async function client(autoConnect = true) {
  let changeNetwork = () => {};
  const watchNetwork = (onChange: () => void) => {
    changeNetwork = onChange;
    return () => (changeNetwork = () => {});
  };
  const h = createSfuHarness({ autoConnect, watchNetwork, bootstrap: { ...bootstrap("connection-1"), capabilities: { ...NO_CAPABILITIES, iceRestart: true } } }, (connects) => new FakePeerConnection(connects));
  const started = h.client.start(fakeStream());
  if (autoConnect) await started;
  else void started.catch(() => {});
  return { ...h, changeNetwork: () => changeNetwork() };
}

const iceRestarts = (peer: FakePeerConnection) => peer.offerOptions.filter((options) => options?.iceRestart).length;

it("restarts ICE at once when the device moves to another network, though the old path still looks connected", async () => {
  const h = await client();
  expect(h.peers[0].iceConnectionState).toBe("connected");
  h.changeNetwork();
  await vi.waitFor(() => expect(iceRestarts(h.peers[0])).toBe(1));
  expect(h.peers).toHaveLength(1);
});

it("fails the restart when the new network's exchange fails, though the old path still looks connected", async () => {
  const h = await client();
  vi.spyOn(h.transport, "addTracks").mockRejectedValueOnce(new SFUError("The restart answer was lost", "signaling_failed"));
  h.changeNetwork();
  // Setting the restart offer changes the signaling state while the old path still reports connected.
  h.peers[0].dispatchEvent(new Event("signalingstatechange"));
  await vi.waitFor(() => expect(h.client.getSnapshot()).toMatchObject({ connection: { phase: "failed" }, failure: { code: "signaling_failed" } }));
});

it("leaves a connection that never connected to its own recovery", async () => {
  const h = await client(false);
  h.changeNetwork();
  await Promise.resolve();
  expect(iceRestarts(h.peers[0])).toBe(0);
});

// Episode 7e903896's iPad sat on a 0.9 to 2.5 s round trip with bursty loss. An ICE restart there needs more than 8 s, and failing
// it costs a whole new session, which needs even longer. The restart now waits while ICE keeps moving and fails once it stops.
it.each([
  ["reconnects", true],
  ["fails, once nothing moves,", false],
] as const)("an ICE restart on a 2.5 s round trip %s", async (_outcome, moves) => {
  vi.useFakeTimers();
  const h = createSfuHarness({ bootstrap: { ...bootstrap("connection-1"), capabilities: { ...NO_CAPABILITIES, iceRestart: true } } }, (connects) => new FakePeerConnection(connects));
  const addTracks = h.transport.addTracks.bind(h.transport);
  vi.spyOn(h.transport, "addTracks").mockImplementation(async (input) => {
    await new Promise((resolve) => setTimeout(resolve, 2500));
    return addTracks(input);
  });
  const started = h.client.start(fakeStream());
  await vi.advanceTimersByTimeAsync(3000);
  await started;
  const peer = h.peers[0];
  peer.setStates("failed", "failed");
  // The restart's exchange answers after 2.5 s; ICE starts its checks at 5 s, finds a pair at 13 s and DTLS is done at 20 s.
  const steps = [
    [5000, "connecting", "checking"],
    [8000, "connecting", "connected"],
    [7000, "connected", "connected"],
  ] as const;
  for (const [afterMs, connection, ice] of steps) {
    await vi.advanceTimersByTimeAsync(afterMs);
    if (moves || ice === "checking") peer.setStates(connection, ice);
  }
  await vi.advanceTimersByTimeAsync(moves ? 100 : 20_000);
  expect(iceRestarts(peer)).toBe(1);
  expect(h.client.getSnapshot().connection.phase).toBe(moves ? "live" : "failed");
  expect(h.peers).toHaveLength(1);
});

it("fails an ICE restart 30 s after it starts, however long its answer took", async () => {
  vi.useFakeTimers();
  const h = createSfuHarness({ bootstrap: { ...bootstrap("connection-1"), capabilities: { ...NO_CAPABILITIES, iceRestart: true } } }, (connects) => new FakePeerConnection(connects));
  const addTracks = h.transport.addTracks.bind(h.transport);
  let calls = 0;
  vi.spyOn(h.transport, "addTracks").mockImplementation(async (input) => {
    await new Promise((resolve) => setTimeout(resolve, calls++ === 0 ? 2500 : 12_000));
    return addTracks(input);
  });
  const started = h.client.start(fakeStream());
  await vi.advanceTimersByTimeAsync(3000);
  await started;
  const peer = h.peers[0];
  peer.setStates("failed", "failed");
  // The answer takes 12 s, ICE starts checking a second later and never finds a pair.
  await vi.advanceTimersByTimeAsync(13_000);
  peer.setStates("connecting", "checking");
  await vi.advanceTimersByTimeAsync(16_000);
  expect(h.client.getSnapshot().connection.phase).not.toBe("failed");
  await vi.advanceTimersByTimeAsync(1100);
  expect(iceRestarts(peer)).toBe(1);
  expect(h.client.getSnapshot().connection.phase).toBe("failed");
});
