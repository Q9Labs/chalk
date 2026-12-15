import { afterEach, expect, it, vi } from "vitest";
import { FakePeerConnection } from "../../../client/src/media/fake-peer-connection.test.helpers";
import { bootstrap, createSfuHarness, fakeStream } from "../../../client/src/media/sfu.test.helpers";
import { ICE_DISCONNECTED_RESTART_MS, NO_CAPABILITIES } from "../../../client/src/media/sfu-limits";

vi.mock("react-native", () => ({ NativeModules: {}, Platform: { OS: "ios" } }));
const { gateNetworkRestarts, NETWORK_HANDOFF_GRACE_MS, NETWORK_RESTART_COOLDOWN_MS, supportsContinualGathering, withContinualGathering } = await import("./continual-gathering");

afterEach(() => vi.useRealTimers());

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

/** Stats rows: the transport names the selected pair; each pair reports what it has heard. */
const transport = (selectedCandidatePairId: string) => ["transport", { id: "transport", timestamp: 0, type: "transport", selectedCandidatePairId }] as const;
const pair = (id: string, bytesReceived: number, responsesReceived: number) => [id, { id, timestamp: 0, type: "candidate-pair", bytesReceived, responsesReceived }] as const;

/** A connection whose selected Wi-Fi pair counts bytes each time it is read while packets flow. */
function path(connectionState: RTCPeerConnectionState, iceConnectionState: RTCIceConnectionState, flowing: boolean) {
  let bytes = 1_000;
  return {
    connectionState,
    iceConnectionState,
    getStats: async () => {
      if (flowing) bytes += 500;
      return new Map<string, unknown>([transport("wifi"), pair("wifi", bytes, 40)]);
    },
  };
}

it("adds continual gathering and keeps the rest of the configuration", () => {
  const configuration = { iceServers: [{ urls: "stun:stun.chalk.test" }], bundlePolicy: "max-bundle" as const, iceCandidatePoolSize: 1 };
  expect(withContinualGathering(configuration)).toEqual({ ...configuration, continualGatheringPolicy: "gather_continually" });
});

it.each([
  ["android", undefined, true],
  ["ios", { continualGatheringPolicySupported: () => true }, true],
  ["ios", {}, false],
  ["ios", undefined, false],
] as const)("on %s with native module %j, continual gathering is %s", (os, webrtc, supported) => {
  expect(supportsContinualGathering(os, webrtc)).toBe(supported);
});

it("skips the ICE restart when continual gathering already moved the call to the new network", async () => {
  vi.useFakeTimers();
  const net = network();
  const restarts = counter();
  const roamed = path("connected", "connected", true);
  gateNetworkRestarts(net.watch, () => roamed)(restarts.count);
  net.change();
  await vi.advanceTimersByTimeAsync(NETWORK_HANDOFF_GRACE_MS);
  expect(restarts.total).toBe(0);
});

// WebRTC keeps a dead pair writable, so "connected", for about 5 s after its last answer; the 3 s
// check sees "connected" on a Wi-Fi path that has gone quiet.
it("restarts ICE when the old path still reads connected but received nothing during the grace", async () => {
  vi.useFakeTimers();
  const net = network();
  const restarts = counter();
  const quiet = path("connected", "connected", false);
  gateNetworkRestarts(net.watch, () => quiet)(restarts.count);
  net.change();
  await vi.advanceTimersByTimeAsync(NETWORK_HANDOFF_GRACE_MS);
  expect(restarts.total).toBe(1);
});

// An idle call sends and receives no media, and media counters leave out connectivity checks. A roam
// shows only as answers to checks on the new cellular pair, while the dead Wi-Fi pair hears nothing.
it("counts answers to connectivity checks on a new pair as a roam on an idle call", async () => {
  vi.useFakeTimers();
  const net = network();
  const restarts = counter();
  let reads = 0;
  const idle = {
    connectionState: "connected" as const,
    iceConnectionState: "connected" as const,
    getStats: async () => {
      reads += 1;
      // WebRTC switched the call to the cellular pair, which has answered three checks.
      return new Map<string, unknown>(reads === 1 ? [transport("wifi"), pair("wifi", 0, 40)] : [transport("cellular"), pair("wifi", 0, 40), pair("cellular", 0, 3)]);
    },
  };
  gateNetworkRestarts(net.watch, () => idle)(restarts.count);
  net.change();
  await vi.advanceTimersByTimeAsync(NETWORK_HANDOFF_GRACE_MS);
  expect(restarts.total).toBe(0);
});

it("restarts ICE on an idle call whose only pair stopped answering checks", async () => {
  vi.useFakeTimers();
  const net = network();
  const restarts = counter();
  const silent = {
    connectionState: "connected" as const,
    iceConnectionState: "connected" as const,
    getStats: async () => new Map<string, unknown>([transport("wifi"), pair("wifi", 0, 40)]),
  };
  gateNetworkRestarts(net.watch, () => silent)(restarts.count);
  net.change();
  await vi.advanceTimersByTimeAsync(NETWORK_HANDOFF_GRACE_MS);
  expect(restarts.total).toBe(1);
});

// A backup cellular pair answers probes, but the call still sits on a Wi-Fi pair that has gone quiet.
it("restarts ICE when only a backup pair answers while the selected pair stalls", async () => {
  vi.useFakeTimers();
  const net = network();
  const restarts = counter();
  let probes = 0;
  const stalled = {
    connectionState: "connected" as const,
    iceConnectionState: "connected" as const,
    getStats: async () => {
      probes += 2;
      return new Map<string, unknown>([transport("wifi"), pair("wifi", 5_000, 40), pair("cellular", 0, probes)]);
    },
  };
  gateNetworkRestarts(net.watch, () => stalled)(restarts.count);
  net.change();
  await vi.advanceTimersByTimeAsync(NETWORK_HANDOFF_GRACE_MS);
  expect(restarts.total).toBe(1);
});

it("restarts ICE when the stats name no selected pair", async () => {
  vi.useFakeTimers();
  const net = network();
  const restarts = counter();
  let bytes = 0;
  const unselected = { connectionState: "connected" as const, iceConnectionState: "connected" as const, getStats: async () => new Map<string, unknown>([pair("wifi", (bytes += 500), 40)]) };
  gateNetworkRestarts(net.watch, () => unselected)(restarts.count);
  net.change();
  await vi.advanceTimersByTimeAsync(NETWORK_HANDOFF_GRACE_MS);
  expect(restarts.total).toBe(1);
});

it("restarts ICE when the stats cannot be read, as it did before continual gathering", async () => {
  vi.useFakeTimers();
  const net = network();
  const restarts = counter();
  const unreadable = { connectionState: "connected" as const, iceConnectionState: "connected" as const, getStats: () => Promise.reject(new Error("closed")) };
  gateNetworkRestarts(net.watch, () => unreadable)(restarts.count);
  net.change();
  await vi.advanceTimersByTimeAsync(NETWORK_HANDOFF_GRACE_MS);
  expect(restarts.total).toBe(1);
});

it.each([
  ["disconnected", "connected", "disconnected"],
  ["failed", "failed", "failed"],
  ["still connecting", "connecting", "checking"],
] as const)("restarts ICE once the grace runs out on a path that is %s", async (_state, connectionState, iceConnectionState) => {
  vi.useFakeTimers();
  const net = network();
  const restarts = counter();
  const observed = path(connectionState, iceConnectionState, true);
  gateNetworkRestarts(net.watch, () => observed)(restarts.count);
  net.change();
  await vi.advanceTimersByTimeAsync(NETWORK_HANDOFF_GRACE_MS - 1);
  expect(restarts.total).toBe(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(restarts.total).toBe(1);
});

it("waits for a flapping radio to go quiet before it judges the path", async () => {
  vi.useFakeTimers();
  const net = network();
  const restarts = counter();
  const quiet = path("connected", "disconnected", false);
  gateNetworkRestarts(net.watch, () => quiet)(restarts.count);
  for (let flap = 0; flap < 10; flap += 1) {
    net.change();
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(restarts.total).toBe(0);
  await vi.advanceTimersByTimeAsync(NETWORK_HANDOFF_GRACE_MS);
  expect(restarts.total).toBe(1);
});

it("lets one network restart through per cooldown, across every connection of the call", async () => {
  vi.useFakeTimers();
  const net = network();
  const restarts = counter();
  const quiet = path("connected", "disconnected", false);
  const gate = gateNetworkRestarts(net.watch, () => quiet);
  const stopFirst = gate(restarts.count);
  net.change();
  await vi.advanceTimersByTimeAsync(NETWORK_HANDOFF_GRACE_MS);
  stopFirst();
  // A replaced connection subscribes again; the cooldown still holds.
  gate(restarts.count);
  net.change();
  await vi.advanceTimersByTimeAsync(NETWORK_HANDOFF_GRACE_MS);
  expect(restarts.total).toBe(1);
  await vi.advanceTimersByTimeAsync(NETWORK_RESTART_COOLDOWN_MS);
  net.change();
  await vi.advanceTimersByTimeAsync(NETWORK_HANDOFF_GRACE_MS);
  expect(restarts.total).toBe(2);
});

it("drops a pending check when the client stops watching", async () => {
  vi.useFakeTimers();
  const net = network();
  const restarts = counter();
  const stop = gateNetworkRestarts(net.watch, () => undefined)(restarts.count);
  net.change();
  stop();
  await vi.advanceTimersByTimeAsync(NETWORK_HANDOFF_GRACE_MS);
  expect(restarts.total).toBe(0);
  expect(net.watching()).toBe(0);
});

/** A fake peer whose selected pair counts bytes on each stats read while packets flow. */
class CountingPeer extends FakePeerConnection {
  flowing = true;
  #bytes = 1_000;
  override async getStats(): Promise<RTCStatsReport> {
    const report = (await super.getStats()) as Map<string, RTCStats>;
    if (this.flowing) this.#bytes += 500;
    report.set("transport", Object.assign({ id: "transport", timestamp: 0, type: "transport" as RTCStatsType }, { selectedCandidatePairId: "candidate-pair" }));
    report.set("candidate-pair", Object.assign({ id: "candidate-pair", timestamp: 0, type: "candidate-pair" as RTCStatsType }, { bytesReceived: this.#bytes, responsesReceived: 0 }));
    return report as unknown as RTCStatsReport;
  }
}

// The gate in front of the real SFU client: the ICE-lite SFU follows the new nomination, so a call that
// roamed needs no SDP exchange, and a call that did not gets one restart on the same peer, never a rebuild.
async function call() {
  vi.useFakeTimers();
  const net = network();
  const peers: CountingPeer[] = [];
  const h = createSfuHarness({ watchNetwork: gateNetworkRestarts(net.watch, () => peers.at(-1)), bootstrap: { ...bootstrap("connection-1"), capabilities: { ...NO_CAPABILITIES, iceRestart: true } } }, (connects) => {
    const peer = new CountingPeer(connects);
    peers.push(peer);
    return peer;
  });
  const started = h.client.start(fakeStream());
  await vi.advanceTimersByTimeAsync(0);
  await started;
  return { ...h, peers, net };
}

const iceRestarts = (peer: FakePeerConnection) => peer.offerOptions.filter((options) => options?.iceRestart).length;

it("keeps a call that roamed to cellular on its connection with no ICE restart", async () => {
  const h = await call();
  h.net.change();
  await vi.advanceTimersByTimeAsync(NETWORK_HANDOFF_GRACE_MS + 1_000);
  expect(iceRestarts(h.peers[0])).toBe(0);
  expect(h.peers).toHaveLength(1);
  expect(h.client.getSnapshot().connection.phase).toBe("live");
});

it("restarts ICE once, on the same connection, when Wi-Fi went quiet but the pair still reads connected", async () => {
  const h = await call();
  h.peers[0].flowing = false;
  h.net.change();
  await vi.advanceTimersByTimeAsync(NETWORK_HANDOFF_GRACE_MS);
  expect(iceRestarts(h.peers[0])).toBe(1);
  expect(h.peers).toHaveLength(1);
});

it("restarts ICE once, on the same connection, when the old path died and nothing roamed", async () => {
  const h = await call();
  h.peers[0].flowing = false;
  h.net.change();
  // ICE stops receiving. The client's disconnected rung fires at 2 s and the gate's check at 3 s;
  // the second must join the first, not start another.
  h.peers[0].setStates("connected", "disconnected");
  await vi.advanceTimersByTimeAsync(ICE_DISCONNECTED_RESTART_MS);
  expect(iceRestarts(h.peers[0])).toBe(1);
  await vi.advanceTimersByTimeAsync(NETWORK_HANDOFF_GRACE_MS);
  expect(iceRestarts(h.peers[0])).toBe(1);
  expect(h.peers).toHaveLength(1);
});
