/** Steps several faults share: a healthy two-person call, a fault window in a seat's media, a join that fails on Sync, an unmute. */
import { HEALTHY, healthyCall } from "./timeline.mjs";

const SYNC_HOST = "sync.chalkmeet.com";

/** A healthy two-person call with per-person seat and media options. */
export const call = (options = {}) => healthyCall(["host", "guest"], options);

/** The guest's media while a fault lasts, healthy otherwise. */
export const during = (from, to, fields) => (second) => (second >= from && second < to ? { ...HEALTHY, ...fields } : HEALTHY);

/** A seat's client failing to join because every Sync socket closed 1006 before Sync startup completed. */
export function syncDialsFail(s, seat, { at = 1, dials = 3, code = "sync_start_failed" } = {}) {
  s.client(seat, at, "state_changed", { state: "joining" });
  for (let n = 0; n < dials; n += 1) s.client(seat, at + 2 + n * 3, "sync_connect_failed", { state: "joining", code, close_code: "1006", sync_host: SYNC_HOST, online: "true", network_type: "wifi", attempt: n + 1, duration_ms: 40 });
  const gaveUp = at + 3 + dials * 3;
  s.client(seat, gaveUp - 0.5, "space_join_span", { state: "joining", outcome: "failed", step: "start_sync", code, duration_ms: (gaveUp - at) * 1000 });
  s.client(seat, gaveUp, "connection_failed", { state: "joining", code });
  s.record(seat, gaveUp + 0.5, "client.call_ended", { end_reason: "join_failed", client_session_id: `cs-${seat.source.slice(-6)}` });
  return gaveUp;
}

/** The unmute legs the node logs for one unmute of the host's microphone heard by the guest. */
export function unmute(s, host, guest, { at, voicedMs, forwardMs }) {
  s.sfu(at, "sfu.publication.held", host, { source: "microphone", media_kind: "audio", held: false, unmute_seq: 1 });
  s.sfu(at + voicedMs / 1000, "sfu.unmute.first_voiced", host, { source: "microphone", unmute_seq: 1, since_unmute_ms: voicedMs });
  s.sfu(at + (voicedMs + forwardMs) / 1000, "sfu.unmute.first_forwarded", guest, { publisher_id: host.participant, source: "microphone", unmute_seq: 1, since_voiced_ms: forwardMs, since_unmute_ms: voicedMs + forwardMs });
}
