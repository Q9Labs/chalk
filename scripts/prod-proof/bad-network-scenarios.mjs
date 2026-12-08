// The bad-network scenarios (bad-network.mjs). Each shapes guest 2's link, both directions, with netlab.py's fields.
//
// A "steady" scenario is a network the person already has when they join: the shape is in force before guest 2 joins and holds for
// holdS seconds of call, then clears, and the run watches watchS seconds of recovery. An "event" scenario happens to a call that is
// already settled on a clean link: the fault starts after settleS seconds and lasts holdS (0 for an instant change).

/** Gilbert-Elliott bursty loss with a mean loss of `mean` and a mean burst of `burst` consecutive packets. */
const bursty = (mean, burst) => ({ r: 1 / burst, p: mean / (1 - mean) / burst });
const both = (shape) => ({ up: shape, down: shape });

export const SCENARIOS = {
  clean: { kind: "steady", holdS: 30, watchS: 10, profile: {}, about: "No shaping: the control every other scenario is read against." },
  "loss-2": { kind: "steady", holdS: 30, watchS: 15, profile: both({ loss: 0.02 }), about: "2% random loss each way." },
  "loss-10": { kind: "steady", holdS: 30, watchS: 20, profile: both({ loss: 0.1 }), about: "10% random loss each way." },
  burst: { kind: "steady", holdS: 30, watchS: 20, profile: both({ burst: bursty(0.05, 4) }), about: "5% loss in bursts of 4 packets on average (3 to 5 is typical of Wi-Fi and cellular)." },
  "cap-700": { kind: "steady", holdS: 30, watchS: 30, profile: both({ rate_kbps: 700, queue_ms: 250 }), about: "700 kbps each way with a 250 ms drop-tail queue." },
  "cap-300": { kind: "steady", holdS: 30, watchS: 30, profile: both({ rate_kbps: 300, queue_ms: 250 }), about: "300 kbps each way with a 250 ms drop-tail queue." },
  "rtt-300": { kind: "steady", holdS: 30, watchS: 15, profile: both({ delay_ms: 150, jitter_ms: 30 }), about: "300 ms round trip with 30 ms of jitter each way." },
  "far-sfu": { kind: "steady", holdS: 20, watchS: 5, profile: both({ delay_ms: 100, media_only: true }), about: "200 ms round trip to the SFU's media port only, with signalling local: the Nightly latency topology (SFU in sgp1)." },
  "udp-blocked": { kind: "steady", holdS: 30, watchS: 10, profile: both({ block_udp: true }), about: "Every UDP packet dropped, so media must take ICE-TCP." },
  "blackout-2s": { kind: "event", settleS: 10, holdS: 2, watchS: 30, profile: both({ drop_all: true }), about: "Every packet dropped for 2 s, then a clean link again." },
  switch: { kind: "event", settleS: 10, holdS: 0, watchS: 30, profile: null, switch: true, about: "The browser's Wi-Fi goes away and it takes a new address on another uplink." },
};

/** @param {string} list comma-separated names, or "all" */
export function pickScenarios(list) {
  const names = list === "all" ? Object.keys(SCENARIOS) : list.split(",").map((name) => name.trim());
  const unknown = names.filter((name) => !SCENARIOS[name]);
  if (unknown.length) throw new Error(`Unknown scenario ${unknown.join(", ")}; known: ${Object.keys(SCENARIOS).join(", ")}`);
  return names;
}
