// The one-screen summary of a bad-network run: per scenario, the median of each headline number over its repetitions, with the
// spread (min and max) when there was more than one. Pure; bad-network-analysis.test.mjs covers it.

/** The headline numbers, as [label, path into one repetition's card]. */
const HEADLINES = [
  ["join_first_audio_ms", "join.first_audio_ms"],
  ["join_ready_ms", "join.ready_ms"],
  ["down_concealed_pct", "down.during.audio.concealed_pct"],
  ["down_longest_audio_gap_ms", "down.longest_audio_gap_ms"],
  ["down_freezes", "down.during.video.freezes"],
  ["down_freeze_ms", "down.during.video.freeze_ms"],
  ["down_top_layer_pct", "down.during.video.top_layer_pct"],
  ["down_top_layer_back_s", "down.top_layer_back_s"],
  ["down_audio_back_s", "down.audio_back_after_fault_end_s"],
  ["down_ice_restarts", "down.ice_restarts"],
  ["down_new_peer_connections", "down.new_peer_connections"],
  ["up_concealed_pct", "up.during.audio.concealed_pct"],
  ["up_longest_audio_gap_ms", "up.longest_audio_gap_ms"],
  ["up_top_layer_pct", "up.during.video.top_layer_pct"],
  ["link_down_loss_pct", "link.down_loss_pct"],
];

const at = (card, path) => path.split(".").reduce((value, key) => (value == null ? null : value[key]), card);

/** Packets the shape dropped toward the browser while the fault held: proof that it held. A dead or unused uplink is not the shape. */
function link(during) {
  let packets = 0;
  let dropped = 0;
  for (const uplink of Object.values(during ?? {})) {
    packets += uplink.down?.packets ?? 0;
    for (const [key, count] of Object.entries(uplink.down ?? {})) if (key.startsWith("dropped_") && !["dropped_link_down", "dropped_uplink_gone"].includes(key)) dropped += count;
  }
  return { down_loss_pct: packets ? Math.round((dropped / packets) * 1000) / 10 : null };
}

function spread(values) {
  const known = values.filter((value) => typeof value === "number").toSorted((left, right) => left - right);
  if (!known.length) return null;
  const middle = Math.floor(known.length / 2);
  const median = known.length % 2 ? known[middle] : (known[middle - 1] + known[middle]) / 2;
  return values.length === 1 ? median : { median, min: known[0], max: known.at(-1), n: known.length };
}

/** @param {{ scenario: string, runs: any[] }[]} cards */
export function summarize(cards) {
  return Object.fromEntries(
    cards.map(({ scenario, runs }) => {
      const passed = runs.filter((run) => !run.error).map((run) => ({ ...run, link: link(run.netlab?.during) }));
      const row = Object.fromEntries(HEADLINES.map(([label, path]) => [label, spread(passed.map((run) => at(run, path)))]));
      return [scenario, { runs: runs.length, failed: runs.length - passed.length, ...row }];
    }),
  );
}
