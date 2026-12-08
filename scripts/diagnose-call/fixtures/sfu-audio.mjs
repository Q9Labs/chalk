// @ts-check
/**
 * Fixture observations as the row adapter makes them, and the SFU node's audio lines in particular: its mute and unmute of a
 * seat's microphone, the first voiced packet after an unmute, and snapshots of the microphone's cumulative ingress counter.
 */

/** @typedef {import("../proof/evidence.mjs").Observation} Observation */

import { origin } from "../proof/evidence.mjs";

/** Each seat's one media connection. */
export const connectionOf = (/** @type {string} */ participant) => `mc-${participant}`;

/**
 * @param {string} id
 * @param {Omit<Observation, "id" | "query">} rest
 * @returns {Observation}
 */
export const row = (id, rest) => ({ id, ...rest, query: `axiom <api-log-dataset> | where event_id == '${id}'` });

/**
 * One of the node's lines about a seat's microphone, at `when`.
 * @param {string} fact @param {string} episode @param {string} participant @param {string} id @param {number} when @param {string} claim
 * @param {Record<string, string | number | boolean>} value
 */
const sfuLine = (fact, episode, participant, id, when, claim, value) =>
  row(id, { fact, source: "sfu", origin: origin.measured("sfu"), subject: { episode, participant, generation: 1, connection: connectionOf(participant) }, window: { from_ms: when, to_ms: when }, claim, value: { source: "microphone", ...value }, failure: false });

/** The node's mute (held) or unmute of a seat's microphone. @param {string} episode @param {string} participant @param {string} id @param {number} when @param {boolean} held @param {number} seq */
export const heldLine = (episode, participant, id, when, held, seq) => sfuLine("audio.mic_state", episode, participant, id, when, String(held), { media_kind: "audio", held, unmute_seq: seq });

/** The seat's `seq`th unmute at `from` (row `id`) and the mute that ends it at `to` (row `muteId`). @param {string} episode @param {string} participant @param {[string, string]} ids @param {number} from @param {number} to @param {number} seq */
export const unmuted = (episode, participant, [id, muteId], from, to, seq) => [heldLine(episode, participant, id, from, false, seq), heldLine(episode, participant, muteId, to, true, seq)];

/** The first voiced packet after the seat's `seq`th unmute. @param {string} episode @param {string} participant @param {string} id @param {number} when @param {number} seq */
export const voiced = (episode, participant, id, when, seq) => sfuLine("audio.voiced", episode, participant, id, when, String(seq), { unmute_seq: seq, since_unmute_ms: 400 });

/** A snapshot of the microphone's cumulative ingress counter. @param {string} episode @param {string} participant @param {string} id @param {number} when @param {number} packets */
export const ingress = (episode, participant, id, when, packets) => sfuLine("audio.ingress", episode, participant, id, when, "audio", { media_kind: "audio", mid: "0", packets, held: false, final: false });
