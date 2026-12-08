// Page code of the recovery and bad-network runs (recovery.mjs and bad-network.mjs install it as a function in each guest page).
/**
 * Runs in a guest page: every 100 ms records whether media arrived since the last tick, the SDK status, and what getStats says
 * changed. Each sample is { t, fa, fv, status, a, v, h, pcs, ir }: a = [concealed samples, received samples, playout ms,
 * concealment events] and v = [freezes, freeze ms] added since the previous tick, h the tallest video frame that was decoded in the
 * tick (0 when none was), pcs the peer connections the page has made and ir the ICE restarts it has asked for.
 */
export function installRecoverySampler() {
  const now = () => performance.timeOrigin + performance.now();
  const samples = [];
  const previous = new Map();
  // A connection the SDK built after the fault starts its counters at zero, so a key seen for the first time counts from zero.
  const delta = (key, value) => {
    const before = previous.get(key) ?? 0;
    previous.set(key, value ?? 0);
    return Math.max(0, (value ?? 0) - before);
  };
  // Adds one inbound-rtp row's changes since the previous tick to this tick's sample.
  function addVideo(sample, key, row) {
    if (delta(`${key}:frames`, row.framesDecoded) > 0) {
      sample.fv = true;
      sample.h = Math.max(sample.h, row.frameHeight ?? 0);
    }
    sample.v[0] += delta(`${key}:freezes`, row.freezeCount);
    sample.v[1] += delta(`${key}:freezeMs`, (row.totalFreezesDuration ?? 0) * 1000);
  }
  function addAudio(sample, key, row) {
    if (delta(`${key}:packets`, row.packetsReceived) > 0) sample.fa = true;
    sample.a[0] += delta(`${key}:concealed`, row.concealedSamples);
    sample.a[1] += delta(`${key}:samples`, row.totalSamplesReceived);
    sample.a[2] += delta(`${key}:playoutMs`, (row.totalSamplesDuration ?? 0) * 1000);
    sample.a[3] += delta(`${key}:events`, row.concealmentEvents);
  }
  async function readPeer(sample, index, peer) {
    const rows = [...(await peer.getStats()).values()];
    if (!["connected", "completed"].includes(peer.iceConnectionState) && window.proofIcePairs) window.proofIceUnconnected = window.proofIcePairs(peer, rows);
    for (const row of rows) if (row.type === "inbound-rtp") (row.kind === "video" ? addVideo : addAudio)(sample, `${index}:${row.id}`, row);
  }
  async function tick() {
    const peers = window.proofConnections ?? [];
    const sample = { t: 0, fa: false, fv: false, status: null, a: [0, 0, 0, 0], v: [0, 0], h: 0, pcs: peers.length, ir: window.proofIceRestarts ?? 0 };
    try {
      for (const [index, peer] of peers.entries()) if (peer.connectionState !== "closed") await readPeer(sample, index, peer);
    } catch {
      // A peer that closes mid-read gives no sample for this tick.
    }
    const status = window.proofClient?.getSnapshot()?.connection.status ?? null;
    samples.push({ ...sample, t: now(), status: typeof status === "string" ? status : null });
  }
  const loop = async () => {
    await tick();
    setTimeout(loop, 100);
  };
  void loop();
  window.proofSampler = { take: () => samples.splice(0) };
}

/**
 * Runs in a guest page before the SDK loads: counts the ICE restarts the page asks for, by either browser API, and defines
 * proofIcePairs, which summarizes a peer connection's candidate pairs (nominated first) from its getStats rows.
 */
export function installIceProbe() {
  window.proofIceRestarts = 0;
  const prototype = RTCPeerConnection.prototype;
  const createOffer = prototype.createOffer;
  const restartIce = prototype.restartIce;
  prototype.createOffer = function (...args) {
    if (args.find((option) => option && typeof option === "object")?.iceRestart) window.proofIceRestarts += 1;
    return createOffer.apply(this, args);
  };
  prototype.restartIce = function () {
    window.proofIceRestarts += 1;
    return restartIce.apply(this);
  };
  window.proofIcePairs = (peer, rows) => {
    const byId = new Map(rows.map((row) => [row.id, row]));
    const side = (id) => {
      const candidate = byId.get(id);
      return candidate ? `${candidate.protocol}/${candidate.candidateType}${candidate.tcpType ? `/${candidate.tcpType}` : ""} ${candidate.address}:${candidate.port}` : null;
    };
    const pairs = rows
      .filter((row) => row.type === "candidate-pair")
      .map((row) => ({ nominated: row.nominated === true, state: row.state, local: side(row.localCandidateId), remote: side(row.remoteCandidateId), sent: row.requestsSent, answered: row.responsesReceived }))
      .toSorted((left, right) => Number(right.nominated) - Number(left.nominated));
    return { connection: peer.connectionState, ice: peer.iceConnectionState, pairs: pairs.slice(0, 6) };
  };
  // The latest summary of a connection that was not connected, kept because the SDK closes a connection that never connects.
  window.proofIceUnconnected = null;
}

/** Runs in a guest page: each open peer connection's candidate pairs now, and the last seen while one was not connected. */
export async function iceReport() {
  const now = [];
  for (const peer of window.proofConnections ?? []) if (peer.connectionState !== "closed") now.push(window.proofIcePairs(peer, [...(await peer.getStats()).values()]));
  return { now, unconnected: window.proofIceUnconnected };
}
