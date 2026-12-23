/**
 * Pairs seen in production calls: something that looks like a fault and is not, next to the real fault that looks like it. The first
 * of each pair must stay quiet and the second must stay loud, so a rule cannot buy quiet by hiding faults. See faults.mjs for what a
 * fault states.
 */
import { call } from "./steps.mjs";
import { HEALTHY, scenario, settle } from "./timeline.mjs";

const VIDEO = { recv_height: 1080, recv_paused_videos: 0, recv_hidden_videos: 0 };
const mic = (playout) => ({ mid: "2", kind: "audio", packets: 500, lost: 0, audio_energy: playout === "playing" ? 40 : 0, playout });
const picture = (packets) => ({ mid: "4", kind: "video", packets, lost: 0 });

/** A track of `seat` that the node counts `packets` of every 10 s, and the viewer's subscription to it. */
function shares(s, seat, viewer, { source = "screen", from, to, packets, layers = 1 }) {
  s.sfu(from, "sfu.publication.started", seat, { source, media_kind: "video" });
  s.sfu(from + 0.1, "sfu.subscription.started", viewer, { publisher_id: seat.participant, source, media_kind: "video", mid: "4" });
  for (let second = from, total = 0; second <= to; second += 10, total += packets) s.sfu(second, "sfu.media.ingress", seat, { source, media_kind: "video", mid: "3", packets: total, bytes: total * 1000, layers, layers_active: layers, held: false, final: second + 10 > to });
}

/** The host talks to a guest who only listens: the guest never publishes, and `media` is what its client measured. */
function listener(media, more = () => {}) {
  const s = scenario();
  const host = s.seat("host", { role: "host" });
  const guest = s.seat("guest", { at: 1 });
  settle(s, host);
  settle(s, guest, media, { publishes: false });
  more(s, guest, host);
  return s.build();
}

const refusedPlay = (s, guest, at) => s.client(guest, at, "audio_receive_stuck", { source: "microphone", receive_state: "bytes_flowing", play_result: "NotAllowedError", duration_ms: 20_000 });
const unplayed = { recv_bitrate_kbps: 30, tracks: [mic("paused")] };

/** The host shares a screen or camera of `packets` every 10 s, and the guest's client measured `guest`. */
function watching({ host = { send_bitrate_kbps: 90 }, guest, ...track }) {
  const { s, seats } = call({ media: { host: () => ({ ...HEALTHY, ...host }), guest: (second) => (second < 60 ? HEALTHY : { ...HEALTHY, ...VIDEO, ...guest }) } });
  shares(s, seats.host, seats.guest, { from: 40, to: 600, ...track });
  return s.build();
}

/**
 * The host mutes at 100 s and shares a screen from 200 s, and the node pauses the guest's microphone subscription with
 * `source_inactive`. The guest's page is in the background, or in sight, while its client receives nothing.
 */
function mutedWhileSharing(page) {
  const { s, seats } = call({ media: { host: (second) => ({ ...HEALTHY, send_bitrate_kbps: second < 100 ? 40 : second < 200 ? 0 : 700 }), guest: (second) => ({ ...HEALTHY, recv_bitrate_kbps: second < 100 ? 40 : 0 }) } });
  const ofHost = { publisher_id: seats.host.participant, source: "microphone", media_kind: "audio", mid: "2" };
  s.client(seats.guest, 90, "platform_changed", { platform_state: page });
  s.sfu(3, "sfu.subscription.started", seats.guest, ofHost);
  s.sfu(100, "sfu.publication.held", seats.host, { source: "microphone", media_kind: "audio", held: true });
  s.sfu(105, "sfu.subscription.paused", seats.guest, { ...ofHost, reason: "source_inactive" });
  shares(s, seats.host, seats.guest, { from: 200, to: 600, packets: 700 });
  return s.build();
}

/** A failed Recording of a two-person call in which the host had a microphone on for `live` seconds, or no one had anything on. */
function recorded(recording, { live = 0, logged = true } = {}) {
  const s = scenario();
  const seats = ["host", "guest"].map((person, at) => s.seat(person, { at }));
  for (const seat of seats) settle(s, seat, () => ({}), { publishes: false });
  if (live > 0) {
    s.sfu(3, "sfu.publication.started", seats[0], { source: "microphone", media_kind: "audio" });
    s.sfu(3 + live, "sfu.publication.held", seats[0], { source: "microphone", media_kind: "audio", held: true });
  }
  s.recording({ status: "failed", pipeline_state: "terminal_failure", jobs: [{ kind: "capture", state: "terminal_failure", error_code: recording, attempt_count: recording === "capture_empty" ? 1 : 0 }], failure_code: recording });
  const built = s.build();
  return logged ? built : { ...built, logs: built.logs.filter((row) => row.service.name !== "chalk-sfu") };
}

const SOUND = ["audio_silent", "audio_stuck"];
const NOTHING_TO_RECORD = { expect: [{ kind: "nobody_published", level: "note", who: null }], mustNot: ["recording_failed"] };
const RECORDING_FAILED = { expect: [{ kind: "recording_failed", level: "broken", who: null }], mustNot: ["nobody_published"] };

export const LOOKALIKES = [
  // A page nobody clicked
  {
    name: "browser: a listener's page nobody has clicked is no fault",
    build: () =>
      listener(
        () => unplayed,
        (s, guest) => [40, 80].forEach((at) => refusedPlay(s, guest, at)),
      ),
    expect: [{ kind: "autoplay_blocked", level: "note", who: "guest", side: "client" }],
    mustNot: SOUND,
  },
  {
    name: "browser: a listener who wrote in the chat and still heard nothing is broken, once",
    build: () =>
      listener(
        () => unplayed,
        (s, guest) => {
          for (const at of [40, 80]) refusedPlay(s, guest, at);
          s.client(guest, 60, "chat_send", { outcome: "accepted" });
        },
      ),
    expect: [{ kind: "autoplay_blocked", level: "broken", who: "guest", side: "client" }],
    mustNot: SOUND,
    only: true,
  },
  {
    name: "browser: a listener whose sound played and was then blocked is broken",
    build: () =>
      listener(
        (second) => (second < 200 ? { recv_bitrate_kbps: 30, tracks: [mic("playing")] } : unplayed),
        (s, guest) => refusedPlay(s, guest, 240),
      ),
    expect: [{ kind: "autoplay_blocked", level: "broken", who: "guest", side: "client" }],
    mustNot: SOUND,
    only: true,
  },
  {
    // No refused play(), so no click would help: the client never started the element.
    name: "browser: a listener whose audio element never played, with no refusal, is broken",
    build: () => listener(() => unplayed),
    expect: [{ kind: "audio_silent", level: "broken", who: "guest" }],
    mustNot: ["autoplay_blocked"],
    only: true,
  },
  {
    // The client's report and its stats tell of one silence.
    name: "browser: an unplayed track that was also reported stuck is one finding",
    build: () =>
      listener(
        () => unplayed,
        (s, guest) => s.client(guest, 60, "audio_receive_stuck", { source: "microphone", receive_state: "element_bound", duration_ms: 20_000 }),
      ),
    expect: [{ kind: "audio_silent", level: "broken", who: "guest" }],
    mustNot: ["audio_stuck"],
    only: true,
  },

  // Little video, because there was little to send
  {
    name: "media: a viewer of a still slide is no fault",
    build: () => watching({ packets: 40, guest: { recv_bitrate_kbps: 38, freeze_ms: 7500, tracks: [mic("playing"), picture(39)] } }),
    expect: [],
    mustNot: ["starved_viewer"],
  },
  {
    name: "media: a viewer who missed most of a moving screen is starved",
    build: () => watching({ packets: 900, host: { send_bitrate_kbps: 900 }, guest: { recv_bitrate_kbps: 38, freeze_ms: 7500, tracks: [mic("playing"), picture(39)] } }),
    expect: [{ kind: "starved_viewer", level: "broken", who: "guest" }],
  },
  {
    // The node probes a slow link with empty packets, which the browser counts, so the packets alone look complete.
    name: "media: a viewer whose screen the node held back for congestion is starved",
    build() {
      const { s, seats } = call({ media: { guest: (second) => (second < 60 ? HEALTHY : { ...HEALTHY, ...VIDEO, recv_bitrate_kbps: 38, tracks: [mic("playing"), picture(1000)] }) } });
      shares(s, seats.host, seats.guest, { from: 40, to: 600, packets: 900 });
      s.sfu(60, "sfu.subscription.paused", seats.guest, { publisher_id: seats.host.participant, source: "screen", media_kind: "video", mid: "4", reason: "congestion" });
      return s.build();
    },
    expect: [{ kind: "starved_viewer", level: "broken", who: "guest" }],
  },
  {
    name: "media: a viewer of a still camera's low layer is no fault",
    build: () => watching({ source: "camera", layers: 2, packets: 400, guest: { recv_bitrate_kbps: 60, freeze_ms: 0, tracks: [mic("playing"), picture(100)] } }),
    expect: [],
    mustNot: ["starved_viewer"],
  },
  {
    name: "media: a viewer whose camera pictures froze is starved",
    build: () => watching({ source: "camera", layers: 2, packets: 400, guest: { recv_bitrate_kbps: 60, freeze_ms: 4000, tracks: [mic("playing"), picture(100)] } }),
    expect: [{ kind: "starved_viewer", level: "broken", who: "guest" }],
  },
  {
    // The node had little to forward because the sender's packets never reached it, which the sender's own stats show.
    name: "media: a viewer of a screen whose uplink failed is starved",
    build: () => watching({ packets: 40, host: { send_bitrate_kbps: 1200 }, guest: { recv_bitrate_kbps: 38, freeze_ms: 7500, tracks: [mic("playing"), picture(39)] } }),
    expect: [{ kind: "starved_viewer", level: "broken", who: "guest", stage: "publishing" }],
  },

  // A source the node paused because it had nothing to forward
  {
    name: "media: a muted publisher's screen is not owed to a page in the background",
    build: () => mutedWhileSharing("hidden"),
    expect: [],
    mustNot: ["media_silence"],
  },
  {
    name: "media: a muted publisher's screen is owed to a page in sight",
    build: () => mutedWhileSharing("visible"),
    expect: [{ kind: "media_silence", level: "broken", who: "guest" }],
  },
  {
    // The node pauses it with the same `source_inactive`, but the publisher never muted: its packets stopped reaching the node.
    name: "media: a source that went inactive while its publisher kept sending is a failed uplink",
    build() {
      const s = scenario();
      const host = s.seat("host", { role: "host" });
      const guest = s.seat("guest", { at: 1 });
      const ofHost = { publisher_id: host.participant, source: "microphone", media_kind: "audio", mid: "2" };
      settle(s, host, () => ({ ...HEALTHY, send_bitrate_kbps: 40 }), { publishes: false });
      settle(s, guest, (second) => ({ ...HEALTHY, recv_bitrate_kbps: second < 100 ? 40 : 0 }));
      s.sfu(2.5, "sfu.publication.started", host, { source: "microphone", media_kind: "audio" });
      s.sfu(3, "sfu.subscription.started", guest, ofHost);
      for (let second = 10; second < 600; second += 10) s.sfu(second, "sfu.media.ingress", host, { source: "microphone", media_kind: "audio", mid: "0", packets: Math.min(second, 100) * 50, bytes: Math.min(second, 100) * 5000, layers: 1, held: false });
      s.sfu(105, "sfu.subscription.paused", guest, { ...ofHost, reason: "source_inactive" });
      return s.build();
    },
    expect: [{ kind: "media_silence", level: "broken", who: "guest", stage: "publishing" }],
  },
  {
    // The client uploads its stats in batches, so they can arrive a minute after the mute that explains them. Its other telemetry, sent
    // at once, tells when its clock started.
    name: "media: a muted publisher whose stats arrive a minute late is no fault",
    build() {
      const { s, seats } = call({ media: { host: () => null } });
      s.sfu(99, "sfu.publication.held", seats.host, { source: "microphone", media_kind: "audio", held: true });
      s.sfu(200, "sfu.publication.held", seats.host, { source: "microphone", media_kind: "audio", held: false });
      for (let end = 12; end < 600; end += 10) s.client(seats.host, end, "call_stats", { ...HEALTHY, connection_id: seats.host.connection, window_ms: 10_000, rtt_ms: 40, recv_loss_pct: 0, send_bitrate_kbps: end > 110 && end <= 200 ? 0 : 1500 }, { received: end + 60 });
      return s.build();
    },
    expect: [],
    mustNot: ["publisher_silent"],
  },

  // A Recording with nothing in it
  { name: "recording: nothing to record is no fault", build: () => recorded("nothing_to_record"), ...NOTHING_TO_RECORD },
  { name: "recording: an empty capture of a call where nothing was on is no fault", build: () => recorded("capture_empty"), ...NOTHING_TO_RECORD },
  { name: "recording: an empty capture of a call where a microphone was on for a moment failed", build: () => recorded("capture_empty", { live: 4 }), ...RECORDING_FAILED },
  { name: "recording: an empty capture with no node rows to prove the call was quiet failed", build: () => recorded("capture_empty", { logged: false }), ...RECORDING_FAILED },
  { name: "recording: an unclaimed capture with no node rows to prove the call was quiet failed", build: () => recorded("capture_stopped_before_completion", { logged: false }), ...RECORDING_FAILED },
];
