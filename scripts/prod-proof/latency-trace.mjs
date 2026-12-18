// Runs in a proof guest's page as an init script, installed after the fixture and only by the latency kit. It records
// timed wire events (Sync frames, SFU signaling replies, the first connected peer connection) without changing what
// the SDK sends or receives, the way installLeaveObservation does. The product SDK carries no trace code.
//
// Every time is performance.timeOrigin + performance.now(). Both guests run on one host, so those readings share the
// host's clock and compare across pages to within the browser's clock resolution (about 0.1 ms).
export function installLatencyTrace() {
  const now = () => performance.timeOrigin + performance.now();
  const MAX_EVENTS = 4000;
  const events = [];
  const log = (k, d, extra) => {
    if (events.length >= MAX_EVENTS) return null;
    const event = { t: now(), k, d, ...extra };
    events.push(event);
    return event;
  };
  const parse = (data) => {
    try {
      return typeof data === "string" ? JSON.parse(data) : null;
    } catch {
      return null;
    }
  };

  // Sync frames. The trace only watches them: it never sends on a socket, so nothing it does can reach the SDK's liveness checks.
  const sentName = (frame) => {
    if (frame?.type === "live_target") return `live_target:${frame.name}:${frame.enabled}`;
    return ["ping", "hello", "entered"].includes(frame?.type) ? frame.type : null;
  };
  const receivedName = (frame) => {
    if (frame?.type === "projection_event") return `projection_event:${frame.stream}`;
    return ["welcome", "entered_ack", "live_target_result", "pong"].includes(frame?.type) ? frame.type : null;
  };
  // Each socket gets a number, so a join can tell the socket it used from a lobby socket that expired.
  const socketIds = new WeakMap();
  let socketCount = 0;
  const idOf = (socket) => socketIds.get(socket);
  const nativeSend = WebSocket.prototype.send;
  WebSocket.prototype.send = function send(data) {
    const frame = parse(data);
    const name = sentName(frame);
    if (name) log("ws_out", name, { s: idOf(this) });
    return nativeSend.call(this, data);
  };
  function observeSocket(socket) {
    socketIds.set(socket, (socketCount += 1));
    const s = idOf(socket);
    log("ws_new", undefined, { s });
    socket.addEventListener("open", () => log("ws_open", undefined, { s }));
    socket.addEventListener("message", (event) => {
      const frame = parse(event.data);
      const name = receivedName(frame);
      if (!name) return;
      log("ws_in", name, { s });
    });
    return socket;
  }
  window.WebSocket = new Proxy(WebSocket, { construct: (target, args, newTarget) => observeSocket(Reflect.construct(target, args, newTarget)) });

  // SFU signaling goes through the API as HTTP; a reply is the response headers arriving.
  const SIGNAL_STEPS = { publications: "publications", subscriptions: "subscriptions", tracks: "tracks", tracks_close: "tracks/close", tracks_update: "tracks/update", renegotiate: "renegotiate" };
  const signalOp = (body) => parse(body)?.op;
  const nativeFetch = window.fetch;
  window.fetch = function traced(input, init) {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input?.url ?? "");
    const path = /\/media\/sfu\/([a-z/]+)(?:\?|$)/.exec(url)?.[1];
    if (!path) return Reflect.apply(nativeFetch, this, [input, init]);
    // The unified route carries the step in the body; the stages read the per-operation names.
    const step = path === "signal" ? (SIGNAL_STEPS[signalOp(init?.body)] ?? path) : path;
    const label = `${(init?.method ?? input?.method ?? "GET").toUpperCase()} ${step}`;
    log("http_start", label);
    // The join's combined request lists the publications and pulls the audio; the stage split needs to know it ran.
    if (step === "tracks" && typeof init?.body === "string" && init.body.includes('"pull_published_audio":true')) log("pull_published");
    return Reflect.apply(nativeFetch, this, [input, init]).then(
      (response) => {
        log("http_end", label);
        return response;
      },
      (error) => {
        log("http_failed", label);
        throw error;
      },
    );
  };

  // The SDK measures each credential read as a "chalk.sfu.credential" user-timing entry, detail {op}.
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) if (entry.name === "chalk.sfu.credential") log("credential", `${entry.detail?.op} ${Math.round(entry.duration * 10) / 10}`);
  }).observe({ type: "measure", buffered: true });

  // The selected ICE candidate pair: candidate types and the pair's check counters. A reading the browser does not give is null.
  // getStats is never called while the SDK or a measured interval runs: a connection only leaves a marker (see below), and the harness
  // asks for the readings with proofTrace.readIce() between measured intervals.
  const CANDIDATE_TYPES = ["host", "srflx", "prflx", "relay"];
  const RELAY_PROTOCOLS = ["udp", "tcp", "tls"];
  const candidateType = (report, id) => {
    const type = typeof id === "string" ? report.get(id)?.candidateType : undefined;
    return CANDIDATE_TYPES.includes(type) ? type : null;
  };
  const counter = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
  async function selectedPair(peer) {
    const report = await peer.getStats();
    let pair;
    for (const row of report.values()) if (row.type === "transport" && row.selectedCandidatePairId) pair = report.get(row.selectedCandidatePairId);
    if (!pair) for (const row of report.values()) if (row.type === "candidate-pair" && row.nominated && row.state === "succeeded") pair = row;
    if (!pair) return null;
    const relayProtocol = typeof pair.localCandidateId === "string" ? report.get(pair.localCandidateId)?.relayProtocol : undefined;
    const protocol = typeof pair.localCandidateId === "string" ? report.get(pair.localCandidateId)?.protocol : undefined;
    return {
      local: candidateType(report, pair.localCandidateId),
      protocol: protocol === "udp" || protocol === "tcp" ? protocol : null,
      remote: candidateType(report, pair.remoteCandidateId),
      relayProtocol: RELAY_PROTOCOLS.includes(relayProtocol) ? relayProtocol : null,
      requestsSent: counter(pair.requestsSent),
      responsesReceived: counter(pair.responsesReceived),
    };
  }

  const READ_TIMEOUT_MS = 2000;
  let peerCount = 0;
  const unread = new Map();
  const NativePeer = window.RTCPeerConnection;
  window.RTCPeerConnection = new Proxy(NativePeer, {
    construct(target, args, newTarget) {
      const peer = Reflect.construct(target, args, newTarget);
      const token = ++peerCount;
      // The hops between signalling and media: each description applied, ICE checking and connected, then DTLS (the connection connected).
      for (const [method, kind, side] of [
        ["setLocalDescription", "sdp_local", "localDescription"],
        ["setRemoteDescription", "sdp_remote", "remoteDescription"],
      ]) {
        // The trace never breaks a page: a connection without the method keeps it as it is.
        if (typeof peer[method] !== "function") continue;
        const native = peer[method].bind(peer);
        peer[method] = (...args) => native(...args).then((result) => (log(kind, peer[side]?.type, { peer: token }), result));
      }
      peer.addEventListener("iceconnectionstatechange", () => {
        if (["checking", "connected", "completed"].includes(peer.iceConnectionState)) log("ice_state", peer.iceConnectionState, { peer: token });
      });
      peer.addEventListener("connectionstatechange", () => {
        if (peer.connectionState !== "connected") return;
        // Only a marker with this page's unique token for the connection: browser timestamps are not unique, so the token is what ties a reading to it.
        const connected = log("ice_connected", undefined, { peer: token });
        if (connected) unread.set(token, { peer, connectedAt: connected.t });
      });
      return peer;
    },
  });

  window.proofTrace = {
    take: (from) => events.filter((event) => event.t >= from),

    // Reads the selected pair of every connection that connected since the last call and records it as an "ice_pair" event with the
    // connection's token and how long after connecting it was read. The counters only grow, so a reading taken a little after connect still
    // shows checks that went unanswered early on. A failed or slow read leaves no event for that connection and never throws.
    async readIce() {
      const waiting = [...unread];
      for (const [token, { peer, connectedAt }] of waiting) {
        unread.delete(token);
        let timer;
        try {
          const pair = await Promise.race([selectedPair(peer), new Promise((_, stop) => (timer = setTimeout(() => stop(new Error("getStats timed out")), READ_TIMEOUT_MS)))]);
          if (pair) log("ice_pair", JSON.stringify({ peer: token, readAfterMs: Math.max(0, Math.round(now() - connectedAt)), ...pair }));
        } catch {
          // The sidecar reading is best effort: this connection has no ice_pair event and its cycle records no pair.
        } finally {
          clearTimeout(timer);
        }
      }
    },

    // The selected candidate pair's current round trip to the SFU, lowest across connected peer connections, in ms. A pair without a current reading stays missing: its lifetime average is not a current round trip.
    async sfuRtt() {
      const values = [];
      for (const peer of window.proofConnections ?? []) {
        if (peer.connectionState !== "connected") continue;
        const report = await peer.getStats();
        let pair;
        for (const row of report.values()) if (row.type === "transport" && row.selectedCandidatePairId) pair = report.get(row.selectedCandidatePairId);
        if (!pair) for (const row of report.values()) if (row.type === "candidate-pair" && row.nominated && row.state === "succeeded") pair = row;
        const seconds = pair?.currentRoundTripTime;
        if (Number.isFinite(seconds)) values.push(seconds * 1000);
      }
      return values.length ? Math.round(Math.min(...values) * 10) / 10 : null;
    },

    // What this page received over the call so far, per kind: the loss share and the browser's jitter estimate. Cumulative since the
    // connection started, summed over the connected peer connections; a kind with no packets reads null.
    async receiveStats() {
      const kinds = { audio: { received: 0, lost: 0, jitter: [] }, video: { received: 0, lost: 0, jitter: [] } };
      for (const peer of window.proofConnections ?? []) {
        if (peer.connectionState !== "connected") continue;
        for (const row of (await peer.getStats()).values()) {
          if (row.type !== "inbound-rtp") continue;
          const kind = kinds[row.kind ?? row.mediaType];
          if (!kind) continue;
          kind.received += row.packetsReceived ?? 0;
          kind.lost += Math.max(0, row.packetsLost ?? 0);
          if (Number.isFinite(row.jitter)) kind.jitter.push(row.jitter * 1000);
        }
      }
      const lossPct = ({ received, lost }) => (received + lost > 0 ? Math.round((lost / (received + lost)) * 10000) / 100 : null);
      const jitterMs = ({ jitter }) => (jitter.length ? Math.round(Math.max(...jitter) * 10) / 10 : null);
      return { audio_loss_pct: lossPct(kinds.audio), video_loss_pct: lossPct(kinds.video), audio_jitter_ms: jitterMs(kinds.audio), video_jitter_ms: jitterMs(kinds.video) };
    },

    // Cumulative audio receive counters summed over the connected peer connections. Two reads a window apart give averages for that window.
    async audioStats() {
      const total = { emitted: 0, jitterBufferDelay: 0, samples: 0, playoutDelay: 0, playoutReported: false };
      for (const peer of window.proofConnections ?? []) {
        if (peer.connectionState !== "connected") continue;
        for (const row of (await peer.getStats()).values()) {
          if (row.type !== "inbound-rtp" || (row.kind ?? row.mediaType) !== "audio") continue;
          total.emitted += row.jitterBufferEmittedCount ?? 0;
          total.jitterBufferDelay += row.jitterBufferDelay ?? 0;
          if (row.totalPlayoutDelay !== undefined && row.totalSamplesCount !== undefined) {
            total.playoutReported = true;
            total.playoutDelay += row.totalPlayoutDelay;
            total.samples += row.totalSamplesCount;
          }
        }
      }
      return total;
    },
  };
}
