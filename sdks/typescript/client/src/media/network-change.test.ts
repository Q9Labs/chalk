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
