// @ts-check
// fallow-ignore-file complexity -- the rule branches on every kind of evidence; scripts/diagnose-call/proof/audio-not-heard.test.mjs covers each branch, which the CRAP estimate cannot see.
/**
 * audio.not_heard: a seat's microphone unmuted for long enough while none of its packets reached the SFU. Every witness is a line the
 * SFU node already writes (areas/audio.json): the node applying each mute and unmute, the first voiced packet after an unmute, and the
 * publication's cumulative ingress counters.
 *
 * "Not voiced" is not "not heard". The node marks a packet voiced from the RFC 6464 level the sender measured on the captured signal,
 * so an unmuted speaker who says nothing, a dead or wrong microphone, and Opus DTX (which sends a comfort-noise packet every 400 ms
 * instead of silence) all look the same at ingress: packets arrive and none is voiced. Only a capture level from the client would
 * tell them apart, and nothing sends one, so an unvoiced unmute is unknown, never broken. What DTX can't produce is a stall: two
 * snapshots of the unparked microphone with equal packet counts prove nothing arrived between them, and that is the finding.
 *
 * The first span of a microphone published unmuted has no unmute line and no voiced witness, so only unmutes are judged.
 */

/** @typedef {import("../../scripts/diagnose-call/proof/profile.mjs").Declaration} Declaration */
/** @typedef {import("../../scripts/diagnose-call/proof/profile.mjs").Seat} Seat */
/** @typedef {import("../../scripts/diagnose-call/proof/profile.mjs").DecideInput} DecideInput */
/** @typedef {import("../../scripts/diagnose-call/proof/profile.mjs").Decision} Decision */
/** @typedef {import("../../scripts/diagnose-call/proof/evidence.mjs").Observation} Observation */
/** @typedef {import("../../scripts/diagnose-call/proof/evidence.mjs").Reading} Reading */
/** @typedef {import("../../scripts/diagnose-call/proof/evidence.mjs").Window} Window */
/** @typedef {{ unmute: Readonly<Observation>, mute: Readonly<Observation> | null, seq: number, window: Window }} Span */
/** @typedef {{ span: Span, from: Readonly<Observation>, to: Readonly<Observation> }} Stall */

export const symptom = "audio.not_heard";

/** Unmuted for less than this is too short to call silent. It is far above DTX's 400 ms keep-alive, so DTX never reads as a stall. */
const SILENT_MIN_MS = 5_000;

export const expected = `while the microphone is unmuted for ${SILENT_MIN_MS / 1000} s or more, its packets keep reaching SFU ingress`;

/** A seat that stayed muted may send no audio, so no ingress for it is the healthy claim; an unmuted seat's stalled ingress is the finding. */
export const healthy_absent = ["audio.ingress"];

/** @param {Declaration} declaration @param {Seat | null} seat */
export const applies = (declaration, seat) => declaration.kind === "episode" && declaration.features.includes("media") && seat !== null && seat.can_publish;

/** @param {Readonly<Observation>} o */
const microphone = (o) => o.value.source === "microphone";
/**
 * The media connection a line is about: the subject's, or the SFU's own `connection_id` while that is still a value. A replaced
 * connection keeps the generation but restarts `unmute_seq` and the counters, so lines of two connections are never paired.
 * @param {Readonly<Observation>} o
 */
const connection = (o) => o.subject.connection ?? o.value.connection_id ?? null;
/** @param {Readonly<Observation>} a @param {Readonly<Observation>} b */
const sameJoin = (a, b) => a.subject.generation === b.subject.generation && connection(a) === connection(b);
/** @param {Readonly<Observation>} a @param {Readonly<Observation>} b */
const byTime = (a, b) => a.window.from_ms - b.window.from_ms;
/** @param {number} ms */
const seconds = (ms) => `${Math.round(ms / 1000)} s`;

/**
 * Each unmute of the microphone, to the next mute of the same join or the end of the window.
 * @param {readonly Readonly<Observation>[]} lines the node's mute (claim true) and unmute (claim false) lines of the microphone, by time
 * @param {Window} window
 * @returns {Span[]}
 */
function unmutes(lines, window) {
  return lines.flatMap((unmute, index) => {
    if (unmute.claim !== "false") return [];
    // The span ends at the join's next line, a mute or (when a mute was not written) the next unmute.
    const next = lines.slice(index + 1).find((later) => sameJoin(later, unmute)) ?? null;
    const mute = next?.claim === "true" ? next : null;
    return [{ unmute, mute, seq: Number(unmute.value.unmute_seq), window: { from_ms: unmute.window.from_ms, to_ms: next ? next.window.from_ms : window.to_ms } }];
  });
}

/**
 * A voiced line answers an unmute only inside its span: a microphone closed and republished on the same connection restarts
 * `unmute_seq`, so a later publication's voiced line of the same number must not answer an earlier unmute.
 * @param {Reading} voiced @param {Span} span
 */
const heard = (voiced, span) => voiced.kind === "present" && voiced.observations.some((o) => microphone(o) && sameJoin(o, span.unmute) && Number(o.claim) === span.seq && o.window.to_ms >= span.window.from_ms && o.window.from_ms <= span.window.to_ms);

/**
 * Two snapshots of the unparked microphone inside the span, of one transceiver, at least SILENT_MIN_MS apart with equal packet
 * counts. The counter only grows, so they prove no packet arrived between them, whatever snapshots were not read.
 * @param {Reading} ingress
 * @param {Span} span
 * @returns {Stall | null}
 */
function stalled(ingress, span) {
  if (ingress.kind !== "present") return null;
  const snapshots = ingress.observations.filter((o) => o.claim === "audio" && microphone(o) && sameJoin(o, span.unmute) && o.value.held === false && o.window.from_ms >= span.window.from_ms && o.window.to_ms <= span.window.to_ms).toSorted(byTime);
  for (const [index, from] of snapshots.entries()) {
    const to = snapshots.findLast((later, at) => at > index && later.value.mid === from.value.mid && later.value.packets === from.value.packets);
    if (to && to.window.from_ms - from.window.to_ms >= SILENT_MIN_MS) return { span, from, to };
  }
  return null;
}

/**
 * Why the unvoiced unmutes stay unknown.
 * @param {readonly Span[]} quiet
 * @param {boolean} complete whether every mute and unmute line was read
 */
function undecided(quiet, complete) {
  const longest = Math.max(...quiet.map((span) => span.window.to_ms - span.window.from_ms));
  const what = `${quiet.length} unmute${quiet.length === 1 ? "" : "s"} (longest ${seconds(longest)}) had no voiced packet read`;
  if (!complete) return `${what}, and the node's mute lines have no delivery ledger, so a mute that was not read could explain it`;
  return `${what}: a silent speaker, DTX and a dead microphone look the same at SFU ingress, and no client capture level tells them apart`;
}

/**
 * @param {DecideInput} input
 * @returns {Decision}
 */
export function decide({ readings, window }) {
  const mic = readings["audio.mic_state"];
  // A camera's mute lines witness the same fact, so only the microphone's own lines count as its state being read.
  const lines = mic.kind === "present" ? mic.observations.filter(microphone).toSorted(byTime) : [];
  if (lines.length === 0) return { status: "unknown", reason: "the node's mute and unmute of the microphone were not read" };
  const spans = unmutes(lines, window).filter((span) => span.window.to_ms - span.window.from_ms >= SILENT_MIN_MS);
  // A stall is judged over the whole unmute, voiced or not, since a microphone can speak and then stop sending without a mute. A mute
  // that was not read could sit inside a span and explain a stall, so a stall counts only when every mute line was read.
  const stalls = mic.complete ? spans.flatMap((span) => stalled(readings["audio.ingress"], span) ?? []) : [];
  if (stalls.length > 0) return finding(stalls);
  const quiet = spans.filter((span) => !heard(readings["audio.voiced"], span));
  return quiet.length === 0 ? { status: "pass" } : { status: "unknown", reason: undecided(quiet, mic.complete) };
}

/**
 * @param {readonly Stall[]} stalls
 * @returns {Decision}
 */
function finding(stalls) {
  const facts = stalls.flatMap(({ span, from, to }) => [
    { text: `microphone ingress stuck at ${from.value.packets} packets`, evidence: [from.id, to.id], window: { from_ms: from.window.from_ms, to_ms: to.window.to_ms }, absent: null },
    { text: "microphone unmuted", evidence: [span.unmute.id, ...(span.mute ? [span.mute.id] : [])], window: span.window, absent: null },
  ]);
  // Packets may have arrived between two stalls, so the window bounds them and the observed line names each one, never one outage.
  const window = { from_ms: stalls[0].from.window.from_ms, to_ms: /** @type {Stall} */ (stalls.at(-1)).to.window.to_ms };
  const lengths = stalls.map(({ from, to }) => seconds(to.window.to_ms - from.window.from_ms));
  return {
    status: "finding",
    outcome: "broken",
    window,
    observed: stalls.length === 1 ? `unmuted, and no microphone packet reached SFU ingress for ${lengths[0]}` : `unmuted, and no microphone packet reached SFU ingress in ${stalls.length} separate stalls of ${lengths.join(", ")}`,
    hop: "sfu_ingress",
    module: "unknown",
    reason: null,
    upstream: "unknown",
    facts,
    hypothesis: null,
    falsify: {
      absence: "a microphone ingress snapshot inside a stalled interval with a higher packet count",
      attribution: "nothing before SFU ingress is witnessed (the client's capture level and outbound RTP), so which hop dropped the packets is unproved",
    },
  };
}
