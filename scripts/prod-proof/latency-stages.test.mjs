import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { AUDIO_KEYS, STAGE_GROUPS } from "../../features/scorecard/stages.mjs";
import { problemOf, DIAGNOSTICS_SCHEMA } from "../../features/scorecard/diagnostics.mjs";
import { audioPath, diagnosticsOf, joinStages, syncRoundTrip, toggleStages } from "./latency-stages.mjs";
import { diagnosticsFile, scorecard } from "./latency-card.mjs";
import { summarize } from "./latency-stats.mjs";
import { METRICS } from "../../features/scorecard/schema.mjs";
import { installLatencyTrace } from "./latency-trace.mjs";

const at = (t, k, d) => ({ t, k, d });
const command = "live_target:set_microphone_enabled:true";
const sender = [at(1040, "ws_out", command), at(1250, "ws_in", "live_target_result"), at(1300, "http_end", "POST tracks")];
const receiver = [at(1150, "ws_in", "projection_event:media"), at(1380, "http_end", "GET publications"), at(1500, "http_end", "POST tracks"), at(1560, "http_end", "PUT renegotiate")];
const trace = { t0: 1000, sender, receiver, command, visibleAt: 1160, finalAt: 1700 };

test("a microphone turn-on splits into stages that add up to the media delay", () => {
  const stages = toggleStages("mic_on", trace);
  assert.deepEqual(stages, {
    "mic_on.prepare": 40,
    "mic_on.sync_fanout": 110,
    "mic_on.roster_apply": 10,
    "mic_on.list_publications": 220,
    "mic_on.pull": 120,
    "mic_on.renegotiate": 60,
    "mic_on.first_media": 140,
    "mic_on.sync_ack": 250,
    "mic_on.sfu_publish": 300,
  });
  const chain = ["prepare", "sync_fanout", "roster_apply", "list_publications", "pull", "renegotiate", "first_media"];
  assert.equal(
    chain.reduce((sum, name) => sum + stages[`mic_on.${name}`], 0),
    trace.finalAt - trace.t0,
  );
});

test("a stage the SDK skipped is null and its time moves to the next stage reached", () => {
  const stages = toggleStages("mic_on", { ...trace, receiver: receiver.filter((event) => event.d !== "GET publications") });
  assert.equal(stages["mic_on.list_publications"], null);
  assert.equal(stages["mic_on.pull"], 340);
});

test("a receiver that pulls from the Sync media item and lists afterwards skips the list stage and keeps the pull time", () => {
  const pullFirst = [at(1150, "ws_in", "projection_event:media"), at(1280, "http_end", "POST tracks"), at(1340, "http_end", "PUT renegotiate"), at(1400, "http_end", "GET publications")];
  const stages = toggleStages("mic_on", { ...trace, receiver: pullFirst });
  assert.equal(stages["mic_on.list_publications"], null);
  assert.equal(stages["mic_on.pull"], 120);
  assert.equal(stages["mic_on.renegotiate"], 60);
  assert.equal(stages["mic_on.first_media"], 360);
});

test("a timeout leaves the stages it never reached null, and an unsent command leaves the chain null", () => {
  const timedOut = toggleStages("mic_on", { ...trace, finalAt: null });
  assert.equal(timedOut["mic_on.first_media"], null);
  assert.equal(timedOut["mic_on.pull"], 120);
  const unsent = toggleStages("mic_on", { ...trace, sender: [] });
  assert.equal(unsent["mic_on.prepare"], null);
  assert.equal(unsent["mic_on.sync_fanout"], null);
  assert.equal(unsent["mic_on.sync_ack"], null);
});

test("a roster frame stamped just before the send, from the other page's clock, counts as zero rather than negative", () => {
  const skewed = toggleStages("mic_on", { ...trace, receiver: [at(1039.5, "ws_in", "projection_event:media"), ...receiver.slice(1)] });
  assert.equal(skewed["mic_on.sync_fanout"], 0);
});

test("a camera turn-off splits into the stages the SDK really runs: the receiver reads publications and drops the track, the sender closes on the SFU", () => {
  const off = toggleStages("camera_off", {
    t0: 1000,
    command: "live_target:set_camera_enabled:false",
    visibleAt: 1100,
    finalAt: 1400,
    sender: [at(1020, "ws_out", "live_target:set_camera_enabled:false"), at(1090, "http_end", "PUT tracks/close"), at(1500, "ws_in", "live_target_result")],
    receiver: [at(1090, "ws_in", "projection_event:media"), at(1250, "http_end", "GET publications")],
  });
  assert.deepEqual(off, {
    "camera_off.prepare": 20,
    "camera_off.sync_fanout": 70,
    "camera_off.roster_apply": 10,
    "camera_off.list_publications": 150,
    "camera_off.track_removed": 150,
    "camera_off.sync_ack": 500,
    "camera_off.sfu_close": 90,
  });
});

test("a turn-off ignores a receiver-side tracks/close, which only a hidden or stalled receiver makes", () => {
  const micOff = "live_target:set_microphone_enabled:false";
  const off = toggleStages("mic_off", {
    t0: 1000,
    command: micOff,
    visibleAt: 1160,
    finalAt: 1700,
    sender: [at(1040, "ws_out", micOff), at(1090, "http_end", "PUT tracks/close"), at(1250, "ws_in", "live_target_result")],
    receiver: [at(1150, "ws_in", "projection_event:media"), at(1380, "http_end", "GET publications"), at(1600, "http_end", "PUT tracks/close")],
  });
  assert.equal("mic_off.close_tracks" in off, false);
  assert.equal("mic_off.renegotiate" in off, false);
  assert.equal(off["mic_off.track_removed"], 320);
  assert.equal(off["mic_off.sfu_close"], 90);
});

test("join leaves sync_entered empty when Sync negotiates no entry confirmation, and still records the rest", () => {
  const events = [at(1010, "ws_new"), at(1100, "ws_open"), at(1300, "ws_in", "welcome"), at(1400, "http_end", "GET publications")];
  const stages = joinStages({ t0: 1000, events });
  assert.equal(stages["join.sync_entered"], null);
  assert.equal(stages["join.sync_welcome"], 200);
  assert.equal(stages["join.sfu_publications"], 400);
});

test("join splits the Sync connect and notes the SFU steps from the call", () => {
  const events = [at(1010, "ws_new"), at(1100, "ws_open"), at(1300, "ws_in", "welcome"), at(1350, "ws_in", "entered_ack"), at(1400, "http_end", "GET publications"), at(1700, "ice_connected"), at(1800, "http_end", "POST tracks"), at(1900, "http_end", "PUT renegotiate")];
  assert.deepEqual(joinStages({ t0: 1000, events }), {
    "join.prepare": 10,
    "join.sync_connect": 90,
    "join.sync_welcome": 200,
    "join.sync_entered": 50,
    "join.sfu_publications": 400,
    "join.sfu_tracks": 800,
    "join.sfu_renegotiate": 900,
    "join.sdp_remote": null,
    "join.ice_checking": null,
    "join.ice_ready": null,
    "join.ice_connected": 700,
    "join.credential_publications": null,
    "join.credential_tracks": null,
    "join.credential_renegotiate": null,
  });
});

test("join splits the media path on the connection that connected first: description, ICE checking, ICE connected, DTLS", () => {
  const on = (t, k, d, peer) => ({ ...at(t, k, d), peer });
  const events = [on(1200, "sdp_remote", "answer", 1), on(1250, "sdp_remote", "answer", 2), on(1260, "ice_state", "checking", 2), on(1300, "ice_state", "checking", 1), on(1500, "ice_state", "connected", 1), on(1900, "ice_connected", undefined, 1)];
  const stages = joinStages({ t0: 1000, events });
  assert.equal(stages["join.sdp_remote"], 200);
  assert.equal(stages["join.ice_checking"], 300, "peer 2 checked first but never connected, so it is not the join's path");
  assert.equal(stages["join.ice_ready"], 500);
  assert.equal(stages["join.ice_connected"], 900, "the DTLS handshake is the 400 ms from ICE connected to connected");
});

test("a join that lists and pulls in one request leaves sfu_publications empty, and sfu_tracks carries the cost", () => {
  const events = [at(1010, "ws_new"), at(1100, "ws_open"), at(1300, "ws_in", "welcome"), at(1500, "pull_published"), at(1900, "http_end", "POST tracks"), at(2200, "http_end", "GET publications"), at(2400, "http_end", "POST renegotiate")];
  const stages = joinStages({ t0: 1000, events });
  assert.equal(stages["join.sfu_publications"], null);
  assert.equal(stages["join.sfu_tracks"], 900);
  assert.equal(stages["join.sfu_renegotiate"], 1400);
});

const socket = (s, k, t, d) => ({ t, k, d, s });

test("join counts the Sync socket stages as zero when the lobby already opened the socket", () => {
  const events = [socket(1, "ws_new", 200), socket(1, "ws_open", 850), socket(1, "ws_out", 1020, "hello"), socket(1, "ws_in", 1300, "welcome"), socket(1, "ws_in", 1350, "entered_ack")];
  const stages = joinStages({ t0: 1000, events });
  assert.equal(stages["join.prepare"], 0);
  assert.equal(stages["join.sync_connect"], 0);
  assert.equal(stages["join.sync_welcome"], 300);
  assert.equal(stages["join.sync_entered"], 50);
});

test("a lobby socket that expired does not make its replacement count as adopted", () => {
  // Socket 1 opened in the lobby and expired. The join dialed socket 2 at 1010 and its upgrade took 600 ms.
  const events = [socket(1, "ws_new", 200), socket(1, "ws_open", 850), socket(2, "ws_new", 1010), socket(2, "ws_open", 1610), socket(2, "ws_out", 1620, "hello"), socket(2, "ws_in", 1900, "welcome"), socket(2, "ws_in", 1950, "entered_ack")];
  const stages = joinStages({ t0: 1000, events });
  assert.equal(stages["join.prepare"], 10);
  assert.equal(stages["join.sync_connect"], 600);
});

test("a lobby socket still upgrading when the join starts counts only the time left", () => {
  const events = [socket(1, "ws_new", 900), socket(1, "ws_open", 1250), socket(1, "ws_out", 1260, "hello"), socket(1, "ws_in", 1500, "welcome")];
  const stages = joinStages({ t0: 1000, events });
  assert.equal(stages["join.prepare"], 0);
  assert.equal(stages["join.sync_connect"], 250);
});

test("the kit records exactly the stages the registry lists", () => {
  for (const group of STAGE_GROUPS.filter((entry) => entry.id !== "join")) {
    assert.deepEqual(Object.keys(toggleStages(group.id, trace)).sort(), group.stages.map((stage) => `${group.id}.${stage.id}`).sort(), group.id);
  }
  const join = STAGE_GROUPS.find((entry) => entry.id === "join");
  assert.deepEqual(Object.keys(joinStages({ t0: 0, events: [] })).sort(), join.stages.map((stage) => `join.${stage.id}`).sort());
});

test("diagnostics are the percentiles of the traced cycles, and absent without a trace", () => {
  assert.equal(diagnosticsOf([{}]), undefined);
  const cycles = [100, 200, 300, 400].map((ms) => ({ trace: { rtt: { sfu_ms: ms, sync_ms: null }, stages: { "mic_on.prepare": ms / 10 } } }));
  const found = diagnosticsOf(cycles);
  assert.deepEqual(found.rtt, { sfu_ms: { n: 4, p50: 200, p95: 400 }, sync_ms: { n: 0, p50: null, p95: null } });
  assert.deepEqual(found.stages, { "mic_on.prepare": { n: 4, p50: 20, p95: 40 } });
  assert.equal(problemOf({ schema: DIAGNOSTICS_SCHEMA, plane: "chalk_sfu", cycles: [], summary: found }), undefined);
});

test("the Sync round trip pairs the SDK's own pings and pongs and invents none", () => {
  const ping = (t) => at(t, "ws_out", "ping");
  const pong = (t) => at(t, "ws_in", "pong");
  assert.equal(syncRoundTrip([]), null);
  assert.equal(syncRoundTrip([ping(100)]), null, "an unanswered ping gives no round trip");
  assert.equal(syncRoundTrip([pong(100)]), null, "a pong with no ping in flight pairs with nothing");
  assert.equal(syncRoundTrip([ping(100), pong(150), ping(1000), pong(1090), ping(2000), pong(2200)]), 90);
  // The first pong answers the oldest ping, like the SDK's link watch, so a lost pong makes later round trips longer, never shorter.
  assert.equal(syncRoundTrip([ping(100), ping(1000), pong(1050)]), 950);
  // A new socket forgets the pings of the old one.
  assert.equal(syncRoundTrip([ping(100), at(500, "ws_new"), ping(1000), pong(1040)]), 40);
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

const counters = (emitted, jitterBufferDelay, samples, playoutDelay) => ({ emitted, jitterBufferDelay, samples, playoutDelay, playoutReported: true });

test("the one-way estimate is network time plus jitter buffer, and playout is reported beside it", () => {
  const found = audioPath(counters(1000, 10, 48000, 100), counters(1100, 12.2, 52800, 1060), { sender: 40, receiver: 60 });
  // jitter buffer: 2.2 s over 100 samples = 22 ms; network: (40 + 60) / 2 = 50 ms; playout: 960 s*samples over 4800 samples = 200 ms.
  assert.deepEqual(found, { "media.network_jitter_one_way_ms": 72, "media.network_ms": 50, "media.jitter_buffer_ms": 22, "media.playout_ms": 200 });
  assert.deepEqual(Object.keys(found), AUDIO_KEYS);
});

test("an estimate the window cannot show is null, and one side's round trip stands in for a missing one", () => {
  const still = counters(1000, 10, 48000, 100);
  assert.deepEqual(audioPath(still, still, { sender: 40, receiver: 60 }), { "media.network_jitter_one_way_ms": null, "media.network_ms": 50, "media.jitter_buffer_ms": null, "media.playout_ms": null });
  const later = { ...counters(1100, 12.2, 52800, 1060), playoutReported: false };
  assert.equal(audioPath(still, later, { sender: 40, receiver: null })["media.network_ms"], 40);
  assert.equal(audioPath(still, later, { sender: 40, receiver: null })["media.playout_ms"], null);
  assert.equal(audioPath(still, later, { sender: null, receiver: null })["media.network_jitter_one_way_ms"], null);
  assert.equal(audioPath(counters(1100, 12.2, 1, 1), counters(1200, 12, 2, 2), { sender: 40, receiver: 60 })["media.network_jitter_one_way_ms"], null, "a counter that went backwards is not a delay");
});

test("the sidecar summarizes the audio parts and omits them when no cycle measured any", () => {
  const trace = (audio) => ({ rtt: { sfu_ms: 1, sync_ms: 1 }, stages: {}, ...(audio ? { audio } : {}) });
  assert.equal(diagnosticsOf([{ trace: trace() }]).audio, undefined);
  const cycles = [60, 70, 80, 90].map((ms) => ({ trace: trace({ "media.network_jitter_one_way_ms": ms }) }));
  const found = diagnosticsOf(cycles);
  assert.deepEqual(found.audio["media.network_jitter_one_way_ms"], { n: 4, p50: 70, p95: 90 });
  assert.equal(problemOf({ schema: DIAGNOSTICS_SCHEMA, plane: "chalk_sfu", cycles: [], summary: found }), undefined);
});

// The card is built from the gated metric ids only, so the audio estimate cannot reach it: the same cycles with and without the
// estimate produce the same card, byte for byte, and the estimate shows up only in the sidecar.
test("the card bytes are identical with and without the one-way estimate", () => {
  const sample = Object.fromEntries(Object.keys(METRICS).map((id) => [id, 100]));
  const cycle = (index, audio) => ({ plane: "chalk_sfu", timestamp: `2026-11-08T00:00:0${index}.000Z`, sample, trace: { rtt: { sfu_ms: 40, sync_ms: 20 }, stages: {}, ...(audio ? { audio } : {}) } });
  const build = (audio) => {
    const cycles = [1, 2, 3].map((index) => cycle(index, audio));
    const report = { cycles, planes: { chalk_sfu: { summary: summarize(cycles.map((entry) => entry.sample)) } } };
    const run = { id: "nightly-1", commit: "a".repeat(40), tier: "nightly", environment: "nightly", startedAt: "2026-11-08T00:00:00.000Z", client: { kind: "browser", browser: "chromium/151", region: "github-hosted", size: "ubuntu-24-04" } };
    return { card: JSON.stringify(scorecard(report, "chalk_sfu", run)), sidecar: diagnosticsFile(report, "chalk_sfu") };
  };
  const without = build(undefined);
  const withEstimate = build({ "media.network_jitter_one_way_ms": 72, "media.network_ms": 50, "media.jitter_buffer_ms": 22, "media.playout_ms": 200 });
  assert.equal(withEstimate.card, without.card);
  assert.equal(withEstimate.card.includes("network_jitter"), false);
  assert.equal(
    Object.keys(METRICS).some((id) => id.startsWith("media.")),
    false,
    "no card metric is named media.*",
  );
  assert.deepEqual(withEstimate.sidecar.summary.audio["media.network_jitter_one_way_ms"], { n: 3, p50: 72, p95: 72 });
  assert.equal(without.sidecar.summary.audio, undefined);
});

test("join records the time the credential provider took for the first call of each operation", () => {
  const events = [at(50, "credential", "publications 4.5"), at(300, "credential", "publications 9"), at(310, "credential", "tracks 120.4"), at(900, "credential", "renegotiate 3"), at(5, "credential", "tracks 77")];
  const stages = joinStages({ t0: 10, events });
  assert.equal(stages["join.credential_publications"], 4.5);
  assert.equal(stages["join.credential_tracks"], 120.4, "a read before the join started is not counted");
  assert.equal(stages["join.credential_renegotiate"], 3);
  assert.equal(joinStages({ t0: 10, events: [] })["join.credential_tracks"], null);
});
