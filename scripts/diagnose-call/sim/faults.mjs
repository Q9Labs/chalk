/**
 * The fault library: every real-world fault class as one deterministic scenario with what each engine must say about it.
 *
 * Each fault has:
 * - `build()`: the scenario, through timeline.mjs, so every store agrees.
 * - `expect`: the findings the fault must produce, by canonical kind, level (`broken`, `degraded` or `note`) and person.
 *   `headline` is the kind the one-line verdict must lead with when another finding competes with it.
 * - `mustNot`: kinds no engine may report, such as a call blamed for a slow speaker.
 * - `catches`: the engines that must name the fault. An engine not listed must still not call the Episode clean or healthy
 *   without naming a gap.
 * - `todo`: per engine, the audit flaw that keeps it from passing today. A todo assertion still runs; it is reported, not failed,
 *   until the fix lands and the todo is removed.
 */
import { HEALTHY, healthyCall, resume, scenario, settle } from "./timeline.mjs";

const SYNC_HOST = "sync.chalkmeet.com";

/** A healthy two-person call with per-person seat and media options. */
const call = (options = {}) => healthyCall(["host", "guest"], options);

/** The guest's media while a fault lasts, healthy otherwise. */
const during = (from, to, fields) => (second) => (second >= from && second < to ? { ...HEALTHY, ...fields } : HEALTHY);

/** A seat's client failing to join because every Sync socket closed 1006 before Sync startup completed. */
function syncDialsFail(s, seat, { at = 1, dials = 3, code = "sync_start_failed" } = {}) {
  s.client(seat, at, "state_changed", { state: "joining" });
  for (let n = 0; n < dials; n += 1) s.client(seat, at + 2 + n * 3, "sync_connect_failed", { state: "joining", code, close_code: "1006", sync_host: SYNC_HOST, online: "true", network_type: "wifi", attempt: n + 1, duration_ms: 40 });
  const gaveUp = at + 3 + dials * 3;
  s.client(seat, gaveUp - 0.5, "space_join_span", { state: "joining", outcome: "failed", step: "start_sync", code, duration_ms: (gaveUp - at) * 1000 });
  s.client(seat, gaveUp, "connection_failed", { state: "joining", code });
  s.record(seat, gaveUp + 0.5, "client.call_ended", { end_reason: "join_failed", client_session_id: `cs-${seat.source.slice(-6)}` });
  return gaveUp;
}

/** The unmute legs the node logs for one unmute of the host's microphone heard by the guest. */
function unmute(s, host, guest, { at, voicedMs, forwardMs }) {
  s.sfu(at, "sfu.publication.held", host, { source: "microphone", media_kind: "audio", held: false, unmute_seq: 1 });
  s.sfu(at + voicedMs / 1000, "sfu.unmute.first_voiced", host, { source: "microphone", unmute_seq: 1, since_unmute_ms: voicedMs });
  s.sfu(at + (voicedMs + forwardMs) / 1000, "sfu.unmute.first_forwarded", guest, { publisher_id: host.participant, source: "microphone", unmute_seq: 1, since_voiced_ms: forwardMs, since_unmute_ms: voicedMs + forwardMs });
}

export const FAULTS = [
  // Join
  {
    name: "join: Sync unreachable",
    class: "join",
    build() {
      const s = scenario();
      const host = s.seat("host", { role: "host" });
      const guest = s.seat("guest", { at: 1, joined: null, left: 40 });
      settle(s, host);
      syncDialsFail(s, guest);
      return s.build();
    },
    expect: [{ kind: "failed_join", level: "broken", who: "guest", side: "Sync" }],
    catches: ["call", "sweep", "live"],
  },
  {
    name: "join: node full refuses admission",
    class: "join",
    build() {
      const s = scenario();
      const host = s.seat("host", { role: "host" });
      const guest = s.seat("guest", { at: 1, joined: null, left: 30 });
      settle(s, host);
      s.client(guest, 2, "state_changed", { state: "joining" });
      s.sfu(4, "sfu.admission.refused", guest, { reason: "node_full", sessions: 120 });
      s.client(guest, 5, "connection_failed", { state: "joining", code: "media_start_failed", media_error_step: "sfu_tracks", media_error_kind: "http" });
      return s.build();
    },
    expect: [{ kind: "admission_refused", level: "broken", who: "guest", side: "SFU" }],
    headline: "admission_refused",
    catches: ["call", "sweep"],
    todo: { call: "verdict.mjs ranks failed_join above the node's refusal it explains (audit 14)", sweep: "sweep reads no sfu.admission.refused (audit 3)" },
  },
  {
    name: "join: Episode at capacity",
    class: "join",
    build() {
      const s = scenario();
      const host = s.seat("host", { role: "host" });
      settle(s, host);
      const guest = s.seat("guest", { at: 1, joined: null, left: 20 });
      s.client(guest, 2, "state_changed", { state: "joining", journey_id: "jr-capacity" });
      s.api(3, "episode.capacity_exceeded", guest, { journey_id: "jr-capacity", limit: 2, participants: 2 });
      s.api(3, "http.failure", null, { journey_id: "jr-capacity", status: 409, code: "episode_full", route: "POST /v1/episodes/{id}/participants" });
      s.client(guest, 4, "connection_failed", { state: "joining", code: "access_initialize_failed", journey_id: "jr-capacity" });
      return s.build();
    },
    expect: [{ kind: "failed_join", level: "broken", who: "guest", side: "API" }],
    catches: ["call", "sweep"],
  },
  {
    name: "join: microphone denied loop",
    class: "join",
    build() {
      const s = scenario();
      const host = s.seat("host", { role: "host" });
      settle(s, host);
      for (const at of [5, 30, 55]) {
        const seat = s.seat("guest", { at, joined: null, left: at + 15 });
        s.client(seat, at + 1, "state_changed", { state: "joining" });
        s.client(seat, at + 2, "device_failed", { state: "joining", device_kind: "microphone", permission_state: "denied" });
      }
      return s.build();
    },
    expect: [{ kind: "mic_denied_loop", level: "broken", who: "guest" }],
    catches: ["call", "sweep"],
    todo: { call: "call reads no device_failed (audit 3, engines disagree)" },
  },
  {
    name: "join: never arrived",
    class: "join",
    build() {
      const s = scenario();
      settle(s, s.seat("host", { role: "host" }));
      s.seat("guest", { at: 1, joined: null, left: 300 });
      return s.build();
    },
    expect: [{ kind: "never_arrived", level: "degraded", who: "guest" }],
    catches: ["call", "sweep"],
    todo: { call: "call has no never_arrived rule (audit 3, engines disagree)" },
  },
  {
    name: "join: ghost seat after a Leave",
    class: "join",
    build() {
      const s = scenario();
      settle(s, s.seat("host", { role: "host" }));
      settle(s, s.seat("guest", { at: 1, left: 100 }));
      s.seat("guest", { at: 103, joined: null, left: 160 });
      return s.build();
    },
    expect: [{ kind: "ghost_seat", level: "note", who: "guest" }],
    catches: ["call", "sweep"],
    todo: { call: "call ranks a ghost seat as a bad call; the sweep notes it (engines disagree)" },
  },
  {
    name: "join: failed join that later recovered",
    class: "join",
    build() {
      const s = scenario();
      settle(s, s.seat("host", { role: "host" }));
      const first = s.seat("guest", { at: 1, joined: null, left: 15 });
      syncDialsFail(s, first);
      settle(s, s.seat("guest", { at: 20 }));
      return s.build();
    },
    expect: [{ kind: "failed_join", level: "degraded", who: "guest", recovered: true }],
    catches: ["call", "sweep"],
    todo: { call: "verdict.mjs takes no recovery into account (audit 14)", sweep: "sweep has no recovery check (audit 14)" },
  },
  {
    name: "join: rejoin with a new generation",
    class: "join",
    build() {
      const s = scenario();
      settle(s, s.seat("host", { role: "host" }));
      const guest = s.seat("guest", { at: 1, left: 200 });
      settle(s, guest);
      settle(s, s.seat("guest", { at: 203, generation: 2 }));
      return s.build();
    },
    expect: [],
    mustNot: ["failed_join", "dropped", "ghost_seat", "connection_expired"],
    catches: ["call", "sweep"],
  },
  {
    name: "join: presence expired",
    class: "join",
    build() {
      const { s, seats } = call({ seat: { guest: { left: 245 } }, media: { guest: (second) => (second < 200 ? HEALTHY : null) } });
      s.journey(seats.guest, 245, "participant.connection_expired", { expiry_path: "lease", last_seen_age_ms: 45_000 });
      return s.build();
    },
    expect: [{ kind: "connection_expired", level: "broken", who: "guest", side: "client" }],
    catches: ["call", "sweep"],
    todo: { sweep: "sweep reads no presence expiry (audit 3)" },
  },

  // ICE and SFU
  {
    name: "ice: TCP-only fallback",
    class: "ice",
    build: () => call({ media: { guest: () => ({ ...HEALTHY, connection_type: "tcp" }) } }).s.build(),
    expect: [{ kind: "tcp_fallback", level: "degraded", who: "guest" }],
    catches: ["call", "sweep"],
    todo: { call: "call reads no candidate types (audit 3, engines disagree)" },
  },
  {
    name: "ice: TURN over TLS",
    class: "ice",
    build: () => call({ media: { guest: () => ({ ...HEALTHY, local_candidate_type: "relay", relay_protocol: "tls" }) } }).s.build(),
    expect: [{ kind: "tcp_fallback", level: "degraded", who: "guest" }],
    catches: ["call", "sweep"],
    todo: { call: "call reads no candidate types (audit 3, engines disagree)" },
  },
  {
    name: "ice: TURN over UDP is no fault",
    class: "ice",
    build: () => call({ media: { guest: () => ({ ...HEALTHY, local_candidate_type: "relay", relay_protocol: "udp" }) } }).s.build(),
    expect: [],
    mustNot: ["tcp_fallback"],
    catches: ["call", "sweep"],
  },
  {
    name: "ice: never connected",
    class: "ice",
    build() {
      const s = scenario();
      settle(s, s.seat("host", { role: "host" }));
      const guest = s.seat("guest", { at: 1, joined: 3, left: 40 });
      s.client(guest, 2, "state_changed", { state: "joining" });
      s.sfu(3, "sfu.session.registered", guest);
      s.sfu(33, "sfu.session.closed", guest, { outcome: "never_connected", cause: "never_connected", connected: false, lifetime_ms: 30_000 });
      s.session(guest, 33, { outcome: "never_connected", cause: "never_connected", connected: false, lifetime_ms: 30_000, connect_ms: null });
      s.client(guest, 34, "connection_failed", { state: "joining", code: "media_start_failed", media_error_step: "peer_connection", media_error_kind: "ice" });
      return s.build();
    },
    expect: [{ kind: "never_connected", level: "broken", who: "guest", stage: "connecting" }],
    headline: "never_connected",
    catches: ["call", "sweep"],
    todo: { call: "verdict.mjs ranks the client's failed_join report above the node's never_connected that explains it (audit 14)", sweep: "sweep reads no sfu.session.closed (audit 3)" },
  },
  {
    name: "ice: peer failed",
    class: "ice",
    build() {
      const s = scenario();
      settle(s, s.seat("host", { role: "host" }));
      const guest = s.seat("guest", { at: 1, left: 235 });
      settle(s, guest, (second) => (second < 200 ? HEALTHY : null), { until: 215, close: { outcome: "dropped", cause: "peer_failed", disconnects: 1, outage_ms: 15_000 } });
      s.sfu(200, "sfu.ice.state", guest, { state: "failed" });
      s.client(guest, 230, "recovery_exhausted", { code: "media_recovery_exhausted", media_error_step: "peer_connection" });
      return s.build();
    },
    expect: [{ kind: "dropped", level: "broken", who: "guest", stage: "connecting" }],
    catches: ["call", "sweep"],
    todo: { sweep: "sweep reads no sfu.session.closed (audit 3)" },
  },
  {
    name: "sfu: node shutdown with a quick reconnect",
    class: "sfu",
    build() {
      const s = scenario();
      settle(s, s.seat("host", { role: "host" }));
      const guest = s.seat("guest", { at: 1 });
      settle(s, guest, undefined, { until: 200, close: { outcome: "interrupted", cause: "node_shutdown" } });
      resume(s, guest, 203, "4b58e31f.c0de1");
      return s.build();
    },
    expect: [{ kind: "node_shutdown", level: "degraded", who: "guest", recovered: true }],
    catches: ["call", "sweep"],
    todo: { call: "a recovered node shutdown is ranked as an unrecovered failure (audit 14)", sweep: "sweep reads no sfu.session.closed (audit 3)" },
  },
  {
    name: "api: 503 media provider failed",
    class: "sfu",
    build() {
      const s = scenario();
      settle(s, s.seat("host", { role: "host" }));
      const guest = s.seat("guest", { at: 1, joined: null, left: 20 });
      s.client(guest, 2, "state_changed", { state: "joining", journey_id: "jr-503" });
      s.api(3, "http.failure", null, { journey_id: "jr-503", status: 503, code: "media_provider_failed", error_code: "media provider failed", route: "POST /v1/episodes/{id}/participants/{id}/media" });
      s.client(guest, 4, "connection_failed", { state: "joining", code: "media_start_failed", journey_id: "jr-503", media_error_step: "access_refresh", http_status: "503" });
      return s.build();
    },
    expect: [{ kind: "failed_join", level: "broken", who: "guest", side: "API" }],
    catches: ["call", "sweep"],
  },

  // Media
  {
    name: "media: publisher silent",
    class: "media",
    build: () => call({ media: { host: during(100, 200, { send_bitrate_kbps: 0 }) } }).s.build(),
    expect: [{ kind: "publisher_silent", level: "broken", who: "host" }],
    catches: ["call", "sweep"],
    todo: { sweep: "sweep reads no media stats (audit 3)" },
  },
  {
    name: "media: receiver never took media",
    class: "media",
    build: () => call({ media: { guest: () => ({ ...HEALTHY, recv_bitrate_kbps: 0 }) } }).s.build(),
    expect: [{ kind: "media_silence", level: "broken", who: "guest" }],
    catches: ["call", "sweep"],
    todo: { sweep: "sweep reads no media stats (audit 3)" },
  },
  {
    name: "media: video flows but the audio is silent",
    class: "media",
    build: () =>
      call({
        media: {
          guest: during(60, 300, {
            tracks: [
              { mid: "0", kind: "audio", packets: 500, lost: 0, audio_energy: 0, playout: "playing" },
              { mid: "1", kind: "video", packets: 900, lost: 0, playout: "unknown" },
            ],
          }),
        },
      }).s.build(),
    expect: [{ kind: "audio_silent", level: "broken", who: "guest", stage: "receiving" }],
    catches: ["call", "sweep"],
    todo: { call: "recv_bitrate_kbps sums audio and video; audio_energy is never read (audit 7)", sweep: "sweep reads no media stats (audit 3)" },
  },
  {
    name: "media: unmute slow on the node",
    class: "media",
    build() {
      const { s, seats } = call();
      unmute(s, seats.host, seats.guest, { at: 100, voicedMs: 100, forwardMs: 3000 });
      s.sfu(1, "sfu.subscription.started", seats.guest, { publisher_id: seats.host.participant, source: "microphone", media_kind: "audio", mid: "0" });
      return s.build();
    },
    expect: [{ kind: "unmute_slow", level: "degraded", who: "host", side: "SFU" }],
    catches: ["call", "sweep"],
    todo: { call: "a slow unmute is ranked broken, not degraded (audit 14)", sweep: "sweep reads no unmute legs (audit 3)" },
  },
  {
    name: "media: slow speaker after unmute is no fault",
    class: "media",
    build() {
      const { s, seats } = call();
      unmute(s, seats.host, seats.guest, { at: 100, voicedMs: 3200, forwardMs: 40 });
      s.sfu(1, "sfu.subscription.started", seats.guest, { publisher_id: seats.host.participant, source: "microphone", media_kind: "audio", mid: "0" });
      return s.build();
    },
    expect: [],
    mustNot: ["unmute_slow"],
    catches: ["call", "sweep"],
    todo: { call: "unmute.mjs applies the budget to a leg that includes the speaker's own pause (audit 6)" },
  },
  {
    name: "media: downlink loss",
    class: "media",
    build: () => call({ media: { guest: during(100, 200, { recv_bitrate_kbps: 60, recv_loss_pct: 11, rtt_ms: 420, available_incoming_kbps: 250, recv_height: 360 }) } }).s.build(),
    expect: [{ kind: "congested_viewer", level: "degraded", who: "guest", side: "client" }],
    catches: ["call", "sweep"],
    todo: { call: "a congested viewer is ranked broken, not degraded (audit 14)", sweep: "sweep reads no media stats (audit 3)" },
  },
  {
    name: "media: hidden tab is no fault",
    class: "media",
    build: () => call({ media: { guest: during(100, 220, { recv_bitrate_kbps: 20, recv_hidden_videos: 1 }) } }).s.build(),
    expect: [{ kind: "viewer_hid_video", level: "note", who: "guest" }],
    mustNot: ["media_silence", "starved_viewer"],
    catches: ["call", "sweep"],
    todo: { sweep: "sweep reads no media stats (audit 3)" },
  },
  {
    name: "media: a retired 1 s session does not mask a long silence",
    class: "media",
    build() {
      const { s, seats } = call({ media: { host: during(200, 500, { recv_bitrate_kbps: 0 }) } });
      s.sfu(3, "sfu.session.closed", seats.guest, { outcome: "ended", cause: "retired", connected: true, lifetime_ms: 1000, connection_id: "3a47f23d.beef1" });
      s.sfu(2, "sfu.session.registered", seats.guest, { connection_id: "3a47f23d.beef1" });
      return s.build();
    },
    expect: [
      { kind: "media_silence", level: "broken", who: "host" },
      { kind: "retired", level: "note", who: "guest", recovered: true },
    ],
    headline: "media_silence",
    catches: ["call", "sweep"],
    todo: { call: "verdict.mjs ranks by KINDS order, so a 1 s retired session leads (audit 14)", sweep: "sweep reads no media stats or session closes (audit 3)" },
  },

  // Browser
  {
    name: "browser: autoplay blocked",
    class: "browser",
    build() {
      const { s, seats } = call();
      s.client(seats.guest, 50, "audio_receive_stuck", { source: "microphone", receive_state: "bytes_flowing", play_result: "NotAllowedError", duration_ms: 20_000 });
      return s.build();
    },
    expect: [{ kind: "autoplay_blocked", level: "broken", who: "guest", side: "client" }],
    catches: ["call", "sweep"],
  },
  {
    name: "browser: Sync closes 1008 then reconnects",
    class: "browser",
    build() {
      const { s, seats } = call();
      s.client(seats.guest, 100, "sync_socket_close", { close_code: "1008", reason: "hello_timeout" });
      s.sync(100, "sync.websocket.closed", seats.guest, { close_code: 1008, reason: "hello_timeout" });
      s.client(seats.guest, 101, "sync_socket_open", {});
      return s.build();
    },
    expect: [{ kind: "sync_socket_closed", level: "degraded", who: "guest" }],
    catches: ["call", "sweep"],
    todo: { call: "call reads no Sync close codes (audit 3, engines disagree)" },
  },
  {
    name: "browser: Sync age limit 1012 is expected",
    class: "browser",
    build() {
      const { s, seats } = call();
      s.client(seats.guest, 100, "sync_socket_close", { close_code: "1012", reason: "age_limit" });
      s.sync(100, "sync.websocket.closed", seats.guest, { close_code: 1012, reason: "age_limit" });
      s.client(seats.guest, 100.5, "sync_socket_open", {});
      return s.build();
    },
    expect: [],
    mustNot: ["sync_socket_closed"],
    catches: ["call", "sweep"],
    todo: { sweep: "every close code but 1000 and 1001 is degraded, even Sync's planned age-limit restart" },
  },

  // Recording and platform
  {
    name: "recording: nobody published",
    class: "recording",
    build() {
      const s = scenario();
      for (const [person, at] of [
        ["host", 0],
        ["guest", 1],
      ])
        settle(s, s.seat(person, { at }), () => ({ recv_bitrate_kbps: 0 }), { publishes: false });
      s.recording({ status: "failed", failure_code: "capture_stopped_before_completion", pipeline_state: "failed", jobs: [{ kind: "capture", state: "terminal_failure", error_code: "capture_stopped_before_completion" }] });
      return s.build();
    },
    expect: [{ kind: "nobody_published", level: "note", who: null }],
    mustNot: ["recording_failed"],
    catches: ["call", "sweep"],
    todo: { call: "call does not judge Recordings (audit 3)", sweep: "a capture stopped before any claim is read as a failed Recording" },
  },
  {
    name: "recording: capture empty",
    class: "recording",
    build() {
      const { s } = call();
      const recording = s.recording({ status: "failed", failure_code: "capture_empty", pipeline_state: "failed", jobs: [{ kind: "capture", state: "terminal_failure", error_code: "capture_empty" }] });
      s.api(610, "recording.capture_empty", null, { recording_id: recording.id, track_count: 2, packet_count: 0, media_bundle_count: 0, gap_bundle_count: 0 });
      return s.build();
    },
    expect: [{ kind: "recording_failed", level: "broken", who: null }],
    catches: ["call", "sweep"],
    todo: { call: "call does not judge Recordings (audit 3)" },
  },
  {
    name: "recording: no recorder claimed the capture in time",
    class: "recording",
    build() {
      const { s } = call();
      s.recording({ status: "failed", failure_code: "capture_reservation_expired", pipeline_state: "failed", jobs: [{ kind: "capture", state: "terminal_failure", error_code: "capture_reservation_expired" }] });
      return s.build();
    },
    expect: [{ kind: "recording_failed", level: "broken", who: null }],
    catches: ["call", "sweep"],
    todo: { call: "call does not judge Recordings (audit 3)" },
  },
];

/** Two Episodes in one window: a synthetic prober Tenant's broken call and a customer's clean one. */
export function proberAndCustomer() {
  const customer = call().s.build();
  const s = scenario({ episode: 2, tenant: "5e000000-0000-4000-8000-0000000000fb", tenantName: "Chalk Synthetic Prober" });
  settle(s, s.seat("probe-host", { role: "host", identityKind: "agent" }));
  syncDialsFail(s, s.seat("probe-guest", { at: 1, joined: null, left: 40, identityKind: "agent" }));
  return { customer, prober: s.build() };
}
