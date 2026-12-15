import { afterEach, expect, it, vi } from "vitest";
import { FakePeerConnection } from "../../../client/src/media/fake-peer-connection.test.helpers";
import { bootstrap, createSfuHarness, fakeStream } from "../../../client/src/media/sfu.test.helpers";
import { ICE_DISCONNECTED_RESTART_MS, NO_CAPABILITIES } from "../../../client/src/media/sfu-limits";
import { gateNetworkRestarts, NETWORK_HANDOFF_GRACE_MS, NETWORK_RESTART_COOLDOWN_MS, withContinualGathering } from "./continual-gathering";

afterEach(() => vi.useRealTimers());

type States = { connectionState: RTCPeerConnectionState; iceConnectionState: RTCIceConnectionState };

function network() {
  let change = () => {};
  let watching = 0;
  const watch = (onChange: () => void) => {
    change = onChange;
    watching += 1;
    return () => {
      change = () => {};
      watching -= 1;
    };
  };
  return { watch, change: () => change(), watching: () => watching };
}

function counter() {
  const restarts = { total: 0, count: () => void (restarts.total += 1) };
  return restarts;
}

it("adds continual gathering and keeps the rest of the configuration", () => {
  const configuration = { iceServers: [{ urls: "stun:stun.chalk.test" }], bundlePolicy: "max-bundle" as const, iceCandidatePoolSize: 1 };
  expect(withContinualGathering(configuration)).toEqual({ ...configuration, continualGatheringPolicy: "gather_continually" });
});

it("skips the ICE restart when continual gathering already moved the call to the new network", () => {
  vi.useFakeTimers();
  const path = network();
  const connection: States = { connectionState: "connected", iceConnectionState: "connected" };
  const restarts = counter();
  gateNetworkRestarts(path.watch, () => connection)(restarts.count);
  path.change();
  vi.advanceTimersByTime(NETWORK_HANDOFF_GRACE_MS);
  expect(restarts.total).toBe(0);
});

it.each([
  ["disconnected", "connected", "disconnected"],
  ["failed", "failed", "failed"],
  ["still connecting", "connecting", "checking"],
] as const)("restarts ICE once the grace runs out on a path that is %s", (_state, connectionState, iceConnectionState) => {
  vi.useFakeTimers();
  const path = network();
  const restarts = counter();
  gateNetworkRestarts(path.watch, () => ({ connectionState, iceConnectionState }))(restarts.count);
  path.change();
  vi.advanceTimersByTime(NETWORK_HANDOFF_GRACE_MS - 1);
  expect(restarts.total).toBe(0);
  vi.advanceTimersByTime(1);
  expect(restarts.total).toBe(1);
});

it("waits for a flapping radio to go quiet before it judges the path", () => {
  vi.useFakeTimers();
  const path = network();
  const connection: States = { connectionState: "connected", iceConnectionState: "disconnected" };
  const restarts = counter();
  gateNetworkRestarts(path.watch, () => connection)(restarts.count);
  for (let flap = 0; flap < 10; flap += 1) {
    path.change();
    vi.advanceTimersByTime(1_000);
  }
  expect(restarts.total).toBe(0);
  vi.advanceTimersByTime(NETWORK_HANDOFF_GRACE_MS);
  expect(restarts.total).toBe(1);
});

it("lets one network restart through per cooldown, across every connection of the call", () => {
  vi.useFakeTimers();
  const path = network();
  const connection: States = { connectionState: "connected", iceConnectionState: "disconnected" };
  const restarts = counter();
  const gate = gateNetworkRestarts(path.watch, () => connection);
  const stopFirst = gate(restarts.count);
  path.change();
  vi.advanceTimersByTime(NETWORK_HANDOFF_GRACE_MS);
  stopFirst();
  // A replaced connection subscribes again; the cooldown still holds.
  gate(restarts.count);
  path.change();
  vi.advanceTimersByTime(NETWORK_HANDOFF_GRACE_MS);
  expect(restarts.total).toBe(1);
  vi.advanceTimersByTime(NETWORK_RESTART_COOLDOWN_MS);
  path.change();
  vi.advanceTimersByTime(NETWORK_HANDOFF_GRACE_MS);
  expect(restarts.total).toBe(2);
});

it("drops a pending check when the client stops watching", () => {
  vi.useFakeTimers();
  const path = network();
  const restarts = counter();
  const stop = gateNetworkRestarts(path.watch, () => undefined)(restarts.count);
  path.change();
  stop();
  vi.advanceTimersByTime(NETWORK_HANDOFF_GRACE_MS);
  expect(restarts.total).toBe(0);
  expect(path.watching()).toBe(0);
});

// The gate in front of the real SFU client: the ICE-lite SFU follows the new nomination, so a call that
// roamed needs no SDP exchange, and a call that did not gets one restart on the same peer, never a rebuild.
async function call() {
  vi.useFakeTimers();
  const path = network();
  const peers: FakePeerConnection[] = [];
  const h = createSfuHarness({ watchNetwork: gateNetworkRestarts(path.watch, () => peers.at(-1)), bootstrap: { ...bootstrap("connection-1"), capabilities: { ...NO_CAPABILITIES, iceRestart: true } } }, (connects) => {
    const peer = new FakePeerConnection(connects);
    peers.push(peer);
    return peer;
  });
  const started = h.client.start(fakeStream());
  await vi.advanceTimersByTimeAsync(0);
  await started;
  return { ...h, path };
}

const iceRestarts = (peer: FakePeerConnection) => peer.offerOptions.filter((options) => options?.iceRestart).length;

it("keeps a call that roamed to cellular on its connection with no ICE restart", async () => {
  const h = await call();
  h.path.change();
  await vi.advanceTimersByTimeAsync(NETWORK_HANDOFF_GRACE_MS + 1_000);
  expect(iceRestarts(h.peers[0])).toBe(0);
  expect(h.peers).toHaveLength(1);
  expect(h.client.getSnapshot().connection.phase).toBe("live");
});

it("restarts ICE once, on the same connection, when the old path died and nothing roamed", async () => {
  const h = await call();
  h.path.change();
  // Wi-Fi is gone and no cellular pair took over: ICE stops receiving. The client's disconnected rung
  // fires at 2 s and the gate's check at 3 s; the second must join the first, not start another.
  h.peers[0].setStates("connected", "disconnected");
  await vi.advanceTimersByTimeAsync(ICE_DISCONNECTED_RESTART_MS);
  expect(iceRestarts(h.peers[0])).toBe(1);
  await vi.advanceTimersByTimeAsync(NETWORK_HANDOFF_GRACE_MS);
  expect(iceRestarts(h.peers[0])).toBe(1);
  expect(h.peers).toHaveLength(1);
});
