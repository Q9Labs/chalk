/** Faults of getting into a call and of its media path: joins, ICE and the SFU node. See faults.mjs for what a fault states. */
import { call, syncDialsFail } from "./steps.mjs";
import { HEALTHY, resume, scenario, settle } from "./timeline.mjs";

export const JOIN_FAULTS = [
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
  },
  {
    // Production, December 2026: a student's mobile network stalled every WebSocket upgrade to Sync for minutes while HTTPS to the API
    // worked; Sync logged no socket for the failed seats and other seats went live, and a later seat finally got in.
    name: "join: Sync join lockout",
    class: "join",
    build() {
      const s = scenario();
      const host = s.seat("host", { role: "host" });
      settle(s, host);
      s.sync(host.joined, "sync.socket.live", host);
      for (const at of [5, 40, 75]) syncDialsFail(s, s.seat("guest", { at, joined: null, left: at + 20 }));
      const back = s.seat("guest", { at: 110 });
      settle(s, back);
      s.sync(back.joined, "sync.socket.live", back);
      return s.build();
    },
    expect: [{ kind: "sync_join_loop", level: "broken", who: "guest" }],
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
  },

  // ICE and SFU
  {
    name: "ice: TCP-only fallback",
    class: "ice",
    build: () => call({ media: { guest: () => ({ ...HEALTHY, connection_type: "tcp" }) } }).s.build(),
    expect: [{ kind: "tcp_fallback", level: "degraded", who: "guest" }],
  },
  {
    name: "ice: TURN over TLS",
    class: "ice",
    build: () => call({ media: { guest: () => ({ ...HEALTHY, local_candidate_type: "relay", relay_protocol: "tls" }) } }).s.build(),
    expect: [{ kind: "tcp_fallback", level: "degraded", who: "guest" }],
  },
  {
    name: "ice: TURN over UDP is no fault",
    class: "ice",
    build: () => call({ media: { guest: () => ({ ...HEALTHY, local_candidate_type: "relay", relay_protocol: "udp" }) } }).s.build(),
    expect: [],
    mustNot: ["tcp_fallback"],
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
  },
];
