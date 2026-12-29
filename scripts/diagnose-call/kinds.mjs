// @ts-check
/**
 * Every kind of finding the engine names, with its level, in the order findings of one level are ranked:
 * - `broken`: the person lost the call or part of it (could not join, dropped, heard or saw nothing, the Recording failed).
 * - `degraded`: the call worked but worse than it should (congestion, a slow unmute, media over TCP, a high round trip).
 * - `note`: worth knowing, not a fault (a ghost seat, a hidden tab, a seat's story, a Recording nobody published to).
 *
 * The order puts a cause before the symptom it explains: the node refusing a session or an admission, or a session that never
 * connected, comes before the client's failed join that reports it. A finding the person recovered from (they got back in and the
 * media flowed again after it) drops one level, so a node shutdown with a quick reconnect is degraded, not broken.
 */

/** @typedef {"broken" | "degraded" | "note"} Level */

/** @type {Record<string, Level>} */
const LEVELS = {
  session_refused: "broken",
  admission_refused: "broken",
  never_connected: "broken",
  failed_join: "broken",
  mic_denied_loop: "broken",
  sync_join_loop: "broken",
  dropped: "broken",
  peer_failed: "broken",
  negotiation_failed: "broken",
  control_failed: "broken",
  drop_needed_rejoin: "broken",
  node_shutdown: "broken",
  connection_lost: "broken",
  connection_expired: "broken",
  autoplay_blocked: "broken",
  audio_stuck: "broken",
  projection_mismatch: "broken",
  chat_send_failed: "broken",
  media_silence: "broken",
  publisher_silent: "broken",
  audio_silent: "broken",
  starved_viewer: "broken",
  recording_failed: "broken",
  uplink_degraded: "degraded",
  node_dropping: "degraded",
  downlink_degraded: "degraded",
  congested_viewer: "degraded",
  unmute_slow: "degraded",
  early_replacement: "degraded",
  never_arrived: "degraded",
  nobody_heard: "degraded",
  annotation_failed: "degraded",
  sync_silent: "degraded",
  reconnect: "degraded",
  sync_socket_closed: "degraded",
  tcp_fallback: "degraded",
  high_rtt: "degraded",
  recording_not_completed: "degraded",
  retired: "note",
  recovered_drop: "note",
  ghost_seat: "note",
  viewer_hid_video: "note",
  nobody_published: "note",
  mic_blocked: "note",
  telemetry_refused: "note",
  seat: "note",
};

export const KINDS = Object.keys(LEVELS);
const ORDER = /** @type {const} */ (["broken", "degraded", "note"]);

/** The kinds a person can recover from by getting back in: a failed join, a lost session or a closed socket, not a silent track. */
const RECOVERABLE = new Set(["session_refused", "admission_refused", "never_connected", "failed_join", "dropped", "peer_failed", "negotiation_failed", "control_failed", "node_shutdown", "connection_lost", "connection_expired", "retired"]);

/** One level lower: broken becomes degraded, degraded becomes a note. @param {Level} level @returns {Level} */
const lower = (level) => ORDER[Math.min(ORDER.indexOf(level) + 1, ORDER.length - 1)];

/**
 * Each finding with its level and whether the person recovered, ranked: by level, then unrecovered first, then by kind, then by time.
 * A rule's `benign` finding is a note whatever its kind; `benign` stays true exactly for notes, so the verdict line and the strict exit
 * read the same thing.
 * @template {{ kind: string, participant?: string, to: number, from: number, benign?: boolean }} F
 * @param {F[]} findings
 * @param {(finding: F) => boolean} recovered whether the person got back in and their media flowed after the finding ended
 */
export function ranked(findings, recovered) {
  const judged = findings.map((finding) => {
    const back = RECOVERABLE.has(finding.kind) && recovered(finding);
    const base = finding.benign ? "note" : (LEVELS[finding.kind] ?? "broken");
    const level = back ? lower(base) : base;
    return { ...finding, level, recovered: back, benign: level === "note" };
  });
  return judged.sort((a, b) => ORDER.indexOf(a.level) - ORDER.indexOf(b.level) || Number(a.recovered) - Number(b.recovered) || KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || a.from - b.from);
}

/**
 * The Episode's outcome: its worst finding's level, else `unknown` when a missing source could hide a fault, else `clean`. Clean says
 * the rules found nothing in rows from every source, not that every second of the call was fine.
 * @param {readonly { level: Level }[]} findings @param {readonly { blocks: boolean }[]} gaps
 * @returns {"broken" | "degraded" | "unknown" | "clean"}
 */
export function outcomeOf(findings, gaps) {
  if (findings.some((finding) => finding.level === "broken")) return "broken";
  if (findings.some((finding) => finding.level === "degraded")) return "degraded";
  return gaps.some((gap) => gap.blocks) ? "unknown" : "clean";
}
