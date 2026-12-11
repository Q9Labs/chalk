/** Faults of the media itself, of the browser, and of the Recording. See faults.mjs for what a fault states. */
import { call, during, syncDialsFail, unmute } from "./steps.mjs";
import { HEALTHY, scenario, settle } from "./timeline.mjs";

export const MEDIA_FAULTS = [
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
