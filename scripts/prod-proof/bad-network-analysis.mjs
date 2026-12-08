// Turns the samples a guest page took of its own call (installRecoverySampler) into one direction of a bad-network scorecard.
// Pure functions; bad-network-analysis.test.mjs pins them against hand-made samples.
import { INTERRUPTION_MS, flowGap, recoveryOf } from "./recovery-analysis.mjs";

/** The scored window lasts at least this long, so an instant fault (a network switch) or a short one is scored with its aftermath. */
export const MIN_SCORED_MS = 10_000;

/** The camera fixture is 720 p and the SDK's low layer is half size, so a decoded frame taller than 360 is the top layer. */
export const TOP_LAYER_MIN_HEIGHT = 361;

const round = (value, places = 0) => (value === null ? null : Math.round(value * 10 ** places) / 10 ** places);
const inWindow = (samples, from, until) => samples.filter((sample) => sample.t > from && sample.t <= until);

/** What the receiver heard and saw from `from` to `until`. */
export function windowStats(samples, from, until) {
  const picked = inWindow(samples, from, until);
  const [concealed, received, playoutMs, events] = picked.reduce((sum, sample) => sum.map((value, index) => value + (sample.a?.[index] ?? 0)), [0, 0, 0, 0]);
  const [freezes, freezeMs] = picked.reduce((sum, sample) => sum.map((value, index) => value + (sample.v?.[index] ?? 0)), [0, 0]);
  const top = picked.filter((sample) => sample.h >= TOP_LAYER_MIN_HEIGHT).length;
  return {
    seconds: round((until - from) / 1000, 1),
    audio: {
      // Concealed samples are the ones the jitter buffer made up because the packet was missing or late.
      concealed_pct: received ? round((concealed / received) * 100, 2) : null,
      concealed_ms: received ? round((concealed * playoutMs) / received) : null,
      concealment_events: events,
      played_ms: round(playoutMs),
    },
    video: { freezes, freeze_ms: round(freezeMs), top_layer_pct: picked.length ? round((top / picked.length) * 100, 1) : null },
  };
}

/** Milliseconds from `at` to the first sample that satisfies `test`, or null when none did before `until`. */
function firstAfter(samples, at, until, test) {
  const found = samples.find((sample) => sample.t >= at && sample.t <= until && test(sample));
  return found ? round(found.t - at) : null;
}

/** How long a join took to reach media on the joining page. */
export function joinTimes(samples, joinAt, until) {
  return {
    first_audio_ms: firstAfter(samples, joinAt, until, (sample) => sample.fa),
    first_video_ms: firstAfter(samples, joinAt, until, (sample) => sample.fv),
    top_layer_ms: firstAfter(samples, joinAt, until, (sample) => sample.h >= TOP_LAYER_MIN_HEIGHT),
  };
}

/** Counter growth between the first sample after `from` and the last before `until`. */
function grew(samples, field, from, until) {
  const picked = inWindow(samples, from, until);
  return picked.length ? picked.at(-1)[field] - picked[0][field] : 0;
}

/**
 * Milliseconds from the end of the fault to the first top-layer frame after it, and after any video interruption around it ended;
 * null when video never came back or never reached the top layer before watchEnd.
 */
function topLayerBackMs(samples, videoGap, faultEnd, watchEnd) {
  const interrupted = videoGap.gap_ms > INTERRUPTION_MS;
  if (interrupted && videoGap.back_at === null) return null;
  const from = interrupted ? Math.max(faultEnd, videoGap.back_at) : faultEnd;
  const top = samples.find((sample) => sample.t >= from && sample.t <= watchEnd && sample.h >= TOP_LAYER_MIN_HEIGHT);
  return top ? top.t - faultEnd : null;
}

/**
 * One direction of a scenario. The fault runs from faultStart to faultEnd and the page is watched until watchEnd; a steady
 * scenario's fault is its held shape, an event scenario's is the event. "during" scores at least MIN_SCORED_MS from faultStart.
 * @param {import("./recovery-analysis.mjs").RecoverySample[] & { a?: number[], v?: number[], h: number, pcs: number, ir: number }[]} samples
 * @param {{ faultStart: number, faultEnd: number, watchEnd: number }} window
 */
export function directionCard(samples, { faultStart, faultEnd, watchEnd }) {
  const from = faultStart - 1000;
  const recovery = recoveryOf(samples, { faultStart, faultEnd, watchEnd });
  const videoGap = flowGap(samples, "fv", from, watchEnd);
  const backMs = topLayerBackMs(samples, videoGap, faultEnd, watchEnd);
  return {
    during: windowStats(samples, faultStart, Math.max(faultEnd, faultStart + MIN_SCORED_MS)),
    after: windowStats(samples, faultEnd, watchEnd),
    longest_audio_gap_ms: flowGap(samples, "fa", from, watchEnd).gap_ms,
    longest_video_gap_ms: videoGap.gap_ms,
    audio_back_after_fault_end_s: recovery.audio.back_after_fault_end_s,
    audio_never_back: recovery.audio.never_back,
    video_never_back: recovery.video.never_back,
    top_layer_back_s: backMs === null ? null : round(backMs / 1000, 1),
    ice_restarts: grew(samples, "ir", from, watchEnd),
    new_peer_connections: grew(samples, "pcs", from, watchEnd),
    statuses: recovery.statuses,
  };
}
