import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { joinStages, syncRoundTrip } from "./latency-stages.mjs";
import { installLatencyTrace } from "./latency-trace.mjs";

const at = (t, k, d) => ({ t, k, d });

test("join splits the media path on the connection that connected first: description, ICE checking, ICE connected, DTLS", () => {
  const on = (t, k, d, peer) => ({ ...at(t, k, d), peer });
  const events = [on(1200, "sdp_remote", "answer", 1), on(1250, "sdp_remote", "answer", 2), on(1260, "ice_state", "checking", 2), on(1300, "ice_state", "checking", 1), on(1500, "ice_state", "connected", 1), on(1900, "ice_connected", undefined, 1)];
  const stages = joinStages({ t0: 1000, events });
  assert.equal(stages["join.sdp_remote"], 200);
  assert.equal(stages["join.ice_checking"], 300, "peer 2 checked first but never connected, so it is not the join's path");
  assert.equal(stages["join.ice_ready"], 500);
  assert.equal(stages["join.ice_connected"], 900, "the DTLS handshake is the 400 ms from ICE connected to connected");
});

// The page trace runs against fakes: it must record frames, replies and connection state, send nothing of its own, and still
// pass every frame and request through unchanged. A frame the trace sent would be one the SDK's pong handler could not tell
// from its own, so the test counts every frame that reaches the socket.
test("the page trace records wire events, sends no frame of its own and leaves traffic untouched", async () => {
  const saved = { window: globalThis.window, WebSocket: globalThis.WebSocket, fetch: globalThis.fetch, RTCPeerConnection: globalThis.RTCPeerConnection, proofConnections: globalThis.proofConnections };
  const sent = [];
  class FakeSocket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    send(data) {
      sent.push(data);
    }
  }
  class FakePeer extends EventTarget {
    connectionState = "new";
    iceConnectionState = "new";
    remoteDescription = null;
    async setLocalDescription() {}
    async setRemoteDescription(description) {
      this.remoteDescription = description;
    }
    async getStats() {
      const rows = new Map([
        ["transport", { type: "transport", selectedCandidatePairId: "pair" }],
        ["pair", { type: "candidate-pair", currentRoundTripTime: 0.205 }],
        ["audio", { type: "inbound-rtp", kind: "audio", jitterBufferEmittedCount: 100, jitterBufferDelay: 4, totalSamplesCount: 4800, totalPlayoutDelay: 24 }],
        ["video", { type: "inbound-rtp", kind: "video", jitterBufferEmittedCount: 7, jitterBufferDelay: 9 }],
      ]);
      return rows;
    }
  }
  const fetched = [];
  globalThis.window = globalThis;
  globalThis.WebSocket = FakeSocket;
  globalThis.RTCPeerConnection = FakePeer;
  globalThis.fetch = async (input, init) => {
    fetched.push([input, init]);
    return { ok: true };
  };
  try {
    installLatencyTrace();
    const socket = new globalThis.WebSocket("wss://sync.invalid");
    socket.dispatchEvent(new Event("open"));
    socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "welcome" }) }));
    socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "projection_event", stream: "media" }) }));
    socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "projection_event", stream: "whiteboard" }) }));
    socket.dispatchEvent(new MessageEvent("message", { data: "not json" }));
    socket.send(JSON.stringify({ type: "live_target", name: "set_microphone_enabled", enabled: true }));
    await globalThis.fetch("https://api.invalid/v1/tenants/t/media/sfu/tracks?replacement_cause=x", { method: "POST" });
    await globalThis.fetch("https://api.invalid/v1/tenants/t/media/sfu/publications");
    await globalThis.fetch("https://api.invalid/v1/tenants/t/media/sfu/signal", { method: "POST", body: JSON.stringify({ op: "tracks_close" }) });
    await globalThis.fetch("https://api.invalid/v1/other");
    const peer = new globalThis.RTCPeerConnection();
    await peer.setRemoteDescription({ type: "answer", sdp: "" });
    for (const state of ["checking", "disconnected", "connected"]) {
      peer.iceConnectionState = state;
      peer.dispatchEvent(new Event("iceconnectionstatechange"));
    }
    peer.connectionState = "connected";
    peer.dispatchEvent(new Event("connectionstatechange"));
    globalThis.proofConnections = [peer];

    const labels = globalThis.proofTrace.take(0).map((event) => `${event.k} ${event.d ?? ""}`.trim());
    assert.deepEqual(labels, [
      "ws_new",
      "ws_open",
      "ws_in welcome",
      "ws_in projection_event:media",
      "ws_in projection_event:whiteboard",
      "ws_out live_target:set_microphone_enabled:true",
      "http_start POST tracks",
      "http_end POST tracks",
      "http_start GET publications",
      "http_end GET publications",
      "http_start POST tracks/close",
      "http_end POST tracks/close",
      "sdp_remote answer",
      "ice_state checking",
      "ice_state connected",
      "ice_connected",
    ]);
    assert.equal(fetched.length, 4);
    assert.equal(sent.length, 1);
    const wire = globalThis.proofTrace.take(0).filter((event) => event.k.startsWith("ws_"));
    assert.ok(wire.length > 0 && wire.every((event) => event.s === 1), "every socket event carries the number of its socket");
    assert.equal(await globalThis.proofTrace.sfuRtt(), 205);
    assert.deepEqual(await globalThis.proofTrace.audioStats(), { emitted: 100, jitterBufferDelay: 4, samples: 4800, playoutDelay: 24, playoutReported: true }, "audio rows only");
    // The SDK pings and its pong is dropped: the trace has nothing to answer it with, sends nothing, and reads no round trip.
    socket.send('{"type":"ping"}');
    await sleep(50);
    assert.equal(sent.length, 2, "only the page's own frames reached the socket");
    assert.equal(globalThis.proofTrace.syncRtt, undefined, "the trace has no Sync probe");
    assert.equal(syncRoundTrip(globalThis.proofTrace.take(0)), null);
  } finally {
    await sleep(0);
    Object.assign(globalThis, saved);
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete globalThis[key];
    delete globalThis.proofTrace;
  }
});
