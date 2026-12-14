// The bad-network scenarios (bad-network.mjs). Each shapes guest 2's link, both directions, with netlab.py's fields.
//
// A "steady" scenario is a network the person already has when they join: the shape is in force before guest 2 joins and holds for
// holdS seconds of call, then clears, and the run watches watchS seconds of recovery. An "event" scenario happens to a call that is
// already settled on a clean link: after settleS seconds its steps run, each [seconds into the fault, { profile } or { switch }],
// and the fault window lasts holdS. A "mix-" scenario folds several faults into one 20 s window, so a short suite covers them all.

/** Gilbert-Elliott bursty loss with a mean loss of `mean` and a mean burst of `burst` consecutive packets. */
const bursty = (mean, burst) => ({ r: 1 / burst, p: mean / (1 - mean) / burst });
const both = (shape) => ({ up: shape, down: shape });
const blackout = both({ drop_all: true });

export const SCENARIOS = {
  clean: { kind: "steady", holdS: 30, watchS: 10, profile: {}, about: "No shaping: the control every other scenario is read against." },
  "loss-2": { kind: "steady", holdS: 30, watchS: 15, profile: both({ loss: 0.02 }), about: "2% random loss each way." },
  "loss-10": { kind: "steady", holdS: 30, watchS: 20, profile: both({ loss: 0.1 }), about: "10% random loss each way." },
  burst: { kind: "steady", holdS: 30, watchS: 20, profile: both({ burst: bursty(0.05, 4) }), about: "5% loss in bursts of 4 packets on average (3 to 5 is typical of Wi-Fi and cellular)." },
  "cap-700": { kind: "steady", holdS: 30, watchS: 30, profile: both({ rate_kbps: 700, queue_ms: 250 }), about: "700 kbps each way with a 250 ms drop-tail queue." },
  "cap-300": { kind: "steady", holdS: 30, watchS: 30, profile: both({ rate_kbps: 300, queue_ms: 250 }), about: "300 kbps each way with a 250 ms drop-tail queue." },
  "rtt-300": { kind: "steady", holdS: 30, watchS: 15, profile: both({ delay_ms: 150, jitter_ms: 30 }), about: "300 ms round trip with 30 ms of jitter each way." },
  "far-sfu": { kind: "steady", holdS: 20, watchS: 5, profile: both({ delay_ms: 100, media_only: true }), about: "200 ms round trip to the SFU's media port only, with signalling local: the Nightly latency topology (SFU in sgp1)." },
  "far-lossy": {
    kind: "steady",
    holdS: 30,
    watchS: 15,
    profile: both({ delay_ms: 900, jitter_ms: 300, burst: bursty(0.1, 4) }),
    about: "A phone far from the SFU on a bad cell: 1.8 s round trip with 300 ms of jitter and 10% loss in bursts of 4 packets each way (Episode 7e903896's iPad saw 0.9 to 2.5 s).",
  },
  "udp-blocked": { kind: "steady", holdS: 30, watchS: 10, profile: both({ block_udp: true }), about: "Every UDP packet dropped, so media must take ICE-TCP." },
  "blackout-2s": { kind: "event", settleS: 10, holdS: 2, watchS: 30, steps: [[0, { profile: blackout }]], about: "Every packet dropped for 2 s, then a clean link again." },
  "dead-zone-90s": { kind: "event", settleS: 10, holdS: 90, watchS: 60, steps: [[0, { profile: blackout, switch: true }]], about: "The browser's Wi-Fi goes away and the network it moves to carries nothing for 90 s, while the server still holds the seat." },
  switch: { kind: "event", settleS: 10, holdS: 0, watchS: 30, steps: [[0, { switch: true }]], about: "The browser's Wi-Fi goes away and it takes a new address on another uplink." },
  "mix-mobile": {
    kind: "steady",
    holdS: 20,
    watchS: 10,
    profile: { up: { rate_kbps: 300, queue_ms: 250, delay_ms: 150, jitter_ms: 20, loss: 0.03 }, down: { rate_kbps: 10_000, delay_ms: 150, jitter_ms: 20, loss: 0.03 } },
    about: "A weak phone uplink: 300 kbps up and 10 Mbps down, 300 ms round trip, 3% loss each way (retransmission requests pile on keyframe requests).",
  },
  "mix-2g": { kind: "steady", holdS: 20, watchS: 15, profile: both({ rate_kbps: 100, queue_ms: 300, burst: bursty(0.1, 4) }), about: "2G: 100 kbps each way with 10% loss in bursts of 4 packets; only audio can fit." },
  "mix-bloat": { kind: "steady", holdS: 20, watchS: 15, profile: both({ rate_kbps: 500, queue_ms: 600 }), about: "Bufferbloat: 500 kbps each way behind a 600 ms queue, so delay grows long before anything is dropped." },
  "mix-roam": {
    kind: "event",
    settleS: 8,
    holdS: 16,
    watchS: 15,
    steps: [
      [0, { profile: blackout }],
      [2, { profile: {} }],
      [4, { switch: true }],
      [8, { switch: true }],
      [12, { switch: true }],
    ],
    about: "Roaming: a 2 s blackout, then the browser flaps between Wi-Fi and cellular every 4 s, three times.",
  },
};

/** The short suite: every fault folded into a few 20 s windows, run side by side. */
export const MIXES = Object.keys(SCENARIOS).filter((name) => name.startsWith("mix-"));

/** @param {string} list comma-separated names, where "all" stands for each single fault and "mix" for the short suite */
export function pickScenarios(list) {
  const groups = { all: Object.keys(SCENARIOS).filter((name) => !MIXES.includes(name)), mix: MIXES };
  const names = [...new Set(list.split(",").flatMap((name) => groups[name.trim()] ?? [name.trim()]))];
  const unknown = names.filter((name) => !SCENARIOS[name]);
  if (unknown.length) throw new Error(`Unknown scenario ${unknown.join(", ")}; known: ${Object.keys(SCENARIOS).join(", ")}`);
  return names;
}
