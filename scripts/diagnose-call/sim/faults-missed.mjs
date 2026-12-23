/**
 * Sound and pictures a viewer did not get: a gap in which there was nothing to miss, next to one that lost something and looks the same.
 * See faults-lookalikes.mjs for what a pair is and faults.mjs for what a fault states.
 */
import { HEALTHY, scenario, settle } from "./timeline.mjs";

/** Packets a microphone sends every 10 s while its person talks, and while it is quiet and sends only keep-alives. */
const [TALKS, QUIET] = [500, 25];
const between = (from, to, inside, outside) => (second) => (second >= from && second < to ? inside : outside);

/** The node's rows of one track of `seat`, `packets(second)` of it every 10 s. `again` of them came a second time, of which the node had asked for `asked`. */
function sends(s, seat, { source, kind = "audio", mid, packets, layers = 1, active = layers, again = 0, asked = again }) {
  s.sfu(3, "sfu.publication.started", seat, { source, media_kind: kind });
  for (let second = 10, total = 0; second <= 600; second += 10, total += packets(second - 10)) {
    const ticks = second / 10 - 1;
    s.sfu(second, "sfu.media.ingress", seat, { source, media_kind: kind, mid, packets: total, bytes: total * (kind === "video" ? 1000 : 100), lost: 0, repaired: ticks * again, nack_requested: ticks * asked, jitter_ms: 4, layers, layers_active: active, held: false, final: second === 600 });
  }
}

const MIDS = { microphone: "2", screen_audio: "3", screen: "4", camera: "5" };
const ofSeat = (seat, source) => ({ publisher_id: seat.participant, source, media_kind: source === "microphone" || source === "screen_audio" ? "audio" : "video", mid: MIDS[source] });
const subscribes = (s, viewer, seat, source, at = 3.5) => s.sfu(at, "sfu.subscription.started", viewer, ofSeat(seat, source));

/** What a client's stats list for a received track. */
const sound = (packets, energy, source = "microphone") => ({ mid: MIDS[source], kind: "audio", packets, lost: 0, audio_energy: energy, playout: "playing" });
const picture = (packets, source = "camera") => ({ mid: MIDS[source], kind: "video", packets, lost: 0 });
const LOUD = 40;

/**
 * A call of people who listen to the host. The host sends what `tracks` says, and each listener takes every track of it. `listeners` gives
 * each one's stats, and `more` adds the rows a case is about.
 */
function hearing({ tracks = { microphone: () => TALKS }, listeners, kbps = () => 40, more = () => {}, skips = [] }) {
  const s = scenario();
  const host = s.seat("host", { role: "host" });
  settle(s, host, (second) => ({ ...HEALTHY, send_bitrate_kbps: kbps(second) }), { publishes: false });
  const seats = { host };
  for (const [person, media] of Object.entries(listeners)) {
    seats[person] = s.seat(person, { at: 1 });
    settle(s, seats[person], media, { publishes: false });
  }
  Object.entries(tracks).forEach(([source, packets], at) => sends(s, host, { source, kind: ofSeat(host, source).media_kind, mid: String(at), packets }));
  for (const person of Object.keys(listeners)) for (const source of Object.keys(tracks)) if (!skips.includes(source)) subscribes(s, seats[person], host, source);
  more(s, seats);
  return s.build();
}

const FLOWS = { ...HEALTHY, send_bitrate_kbps: undefined };
const hears = { ...FLOWS, tracks: [sound(TALKS, LOUD), picture(900)] };
const NOTHING = { ...FLOWS, recv_bitrate_kbps: 0, recv_height: 0, tracks: [] };
const stuck = (s, seat, at, state = "announced") => s.client(seat, at, "audio_receive_stuck", { source: "microphone", receive_state: state, duration_ms: 12_000 });
const wrote = (s, seat, at) => s.client(seat, at, "chat_send", { outcome: "accepted" });

/** The host's connection to the node is down from 100 to 140 s, or up all along while its microphone alone sends nothing. */
const hostSilent = (down) => ({
  tracks: { microphone: between(90, 140, 0, TALKS), camera: down ? between(90, 140, 0, 900) : () => 900 },
  listeners: { guest: between(90, 140, { ...FLOWS, tracks: [sound(0, 0), picture(down ? 0 : 900)] }, hears) },
  more(s, { host, guest }) {
    if (down)
      for (const [at, state] of [
        [100, "disconnected"],
        [140, "connected"],
      ])
        s.sfu(at, "sfu.peer.state", host, { state });
    stuck(s, guest, 125, "track_received");
  },
});

/** Every track decodes to silence for the guest from 200 s on, while a second listener hears the host. */
const wentSilent = (before, more) =>
  hearing({
    tracks: { microphone: () => TALKS, camera: () => 900 },
    listeners: { guest: between(0, 200, { ...FLOWS, tracks: [sound(TALKS, before), picture(900)] }, { ...FLOWS, tracks: [sound(TALKS, 0), picture(900)] }), other: () => hears },
    more,
  });

const AUDIO = ["audio_silent", "audio_stuck", "media_silence"];
const HARMLESS = { expect: [], mustNot: [...AUDIO, "starved_viewer"] };
const broken = (kind, more = {}) => ({ expect: [{ kind, level: "broken", who: "guest", ...more }] });

/** The guest watches the host's screen, which the node held back for congestion for `paused` of every 10 s from 100 s to 200 s. */
const heldBack = ({ paused, packets, got }) =>
  hearing({
    tracks: { microphone: () => TALKS, screen: () => packets },
    listeners: { guest: between(60, 300, { ...FLOWS, recv_height: 1080, recv_paused_videos: 0, recv_hidden_videos: 0, recv_bitrate_kbps: 38, freeze_ms: 7500, ...(got === undefined ? {} : { tracks: [sound(TALKS, LOUD), picture(got, "screen")] }) }, hears) },
    more(s, { host, guest }) {
      for (let at = 61; at < 300; at += 10) {
        s.sfu(at, "sfu.subscription.paused", guest, { ...ofSeat(host, "screen"), reason: "congestion" });
        s.sfu(at + paused, "sfu.subscription.resumed", guest, ofSeat(host, "screen"));
      }
    },
  });

/** The guest watches the host's screen at a trickle from 100 s to 300 s: the node takes in `packets(second)` every 10 s and the guest's client counts `got(second)`. */
const slide = ({ packets, got, ...repairs }) => {
  const s = scenario();
  const [host, guest] = [s.seat("host", { role: "host" }), s.seat("guest", { at: 1 })];
  settle(s, host, () => ({ ...HEALTHY, send_bitrate_kbps: 90 }), { publishes: false });
  const seen = (second) => ({ ...FLOWS, recv_height: 1080, recv_paused_videos: 0, recv_hidden_videos: 0, freeze_ms: 7500, recv_bitrate_kbps: Math.max(1, got(second) * 0.8), tracks: [picture(got(second), "screen")] });
  settle(s, guest, (second) => (second > 100 && second < 300 ? seen(second) : { ...FLOWS, tracks: [picture(got(second), "screen")] }), { publishes: false });
  sends(s, host, { source: "screen", kind: "video", mid: "1", packets, ...repairs });
  subscribes(s, guest, host, "screen");
  return s.build();
};

/** The guest watches a slide that hardly changes, while the host's client says it sends `kbps(second)` and the node takes in little. */
const uplink = (kbps) =>
  hearing({
    kbps,
    tracks: { microphone: () => TALKS, screen: () => 10 },
    listeners: { guest: between(100, 300, { ...FLOWS, recv_height: 1080, recv_paused_videos: 0, recv_hidden_videos: 0, recv_bitrate_kbps: 38, freeze_ms: 7500, tracks: [sound(TALKS, LOUD), picture(10, "screen")] }, hears) },
  });

/** The guest watches a camera set up to send two layers, of which `active` send, and gets 60 of its 400 packets. */
const layered = (active) => {
  const s = scenario();
  const [host, guest] = [s.seat("host", { role: "host" }), s.seat("guest", { at: 1 })];
  settle(s, host, () => ({ ...HEALTHY, send_bitrate_kbps: 400 }), { publishes: false });
  settle(s, guest, between(60, 300, { ...FLOWS, recv_height: 360, recv_paused_videos: 0, recv_hidden_videos: 0, recv_bitrate_kbps: 60, freeze_ms: 0, tracks: [picture(60)] }, { ...FLOWS, tracks: [picture(400)] }), { publishes: false });
  sends(s, host, { source: "camera", kind: "video", mid: "1", packets: () => 400, layers: 2, active });
  subscribes(s, guest, host, "camera");
  return s.build();
};

export const MISSED = [
  // A report of a track that does not play
  {
    // After a reconnect the client forgets that it asked for a track, and reports it while it plays.
    name: "missed: a track reported stuck while the viewer heard it is no fault",
    build: () => hearing({ listeners: { guest: () => hears }, more: (s, { guest }) => stuck(s, guest, 100) }),
    expect: [{ kind: "audio_stuck", level: "note", who: "guest" }],
  },
  {
    // Its other media flows, so only the report says that one microphone is missing.
    name: "missed: a microphone the viewer's client never asked for is stuck",
    build: () =>
      hearing({
        tracks: { microphone: () => TALKS, camera: () => 900 },
        skips: ["microphone"],
        listeners: { guest: () => ({ ...FLOWS, tracks: [picture(900)] }) },
        more(s, { guest }) {
          s.client(guest, 50, "platform_changed", { platform_state: "hidden" });
          stuck(s, guest, 100);
        },
      }),
    ...broken("audio_stuck", { side: "client" }),
    only: true,
  },
  { name: "missed: a track reported stuck while its publisher's connection was down is not the viewer's fault", build: () => hearing(hostSilent(true)), expect: [{ kind: "audio_stuck", level: "note", who: "guest" }] },
  { name: "missed: a microphone that sent nothing while its publisher's camera arrived is stuck", build: () => hearing(hostSilent(false)), ...broken("audio_stuck") },

  // A gap in which nothing arrived
  {
    name: "missed: a gap while the only microphone was quiet is no fault",
    build: () => hearing({ tracks: { microphone: between(90, 170, QUIET, TALKS) }, listeners: { guest: between(100, 160, NOTHING, hears) } }),
    ...HARMLESS,
  },
  {
    name: "missed: a gap that lost a few seconds of speech is a silence",
    build: () => hearing({ tracks: { microphone: (second) => (second >= 90 && second < 170 && second !== 130 ? QUIET : TALKS) }, listeners: { guest: between(100, 160, NOTHING, hears) } }),
    ...broken("media_silence"),
  },
  {
    name: "missed: a gap while a shared slide refreshed now and then is no fault",
    build: () => hearing({ tracks: { screen: between(90, 170, 1, 40) }, listeners: { guest: between(100, 160, NOTHING, { ...FLOWS, tracks: [picture(40, "screen")] }) } }),
    ...HARMLESS,
  },
  {
    // The client reports changes only, so the first word of a tab opened in the background is that it came into sight.
    name: "missed: a shared screen is not owed to a tab opened in the background",
    build: () => hearing({ tracks: { screen: () => 900 }, listeners: { guest: between(0, 300, NOTHING, { ...FLOWS, tracks: [picture(900, "screen")] }) }, more: (s, { guest }) => s.client(guest, 300, "platform_changed", { platform_state: "visible" }) }),
    ...HARMLESS,
  },
  {
    name: "missed: a gap while a shared screen moved is a silence",
    build: () => hearing({ tracks: { screen: () => 900 }, listeners: { guest: between(100, 160, NOTHING, { ...FLOWS, tracks: [picture(900, "screen")] }) } }),
    ...broken("media_silence"),
  },
  {
    // Seen when a class was over: someone opened the empty room for four seconds while another person still sat in it.
    name: "missed: a person who came for a few seconds and left owed nothing",
    build() {
      const s = scenario();
      settle(s, s.seat("guest"), () => ({ ...HEALTHY, send_bitrate_kbps: undefined, recv_bitrate_kbps: 0 }), { publishes: false });
      const passer = s.seat("host", { at: 200, joined: 201, left: 205 });
      settle(s, passer, () => null, { publishes: false });
      s.sfu(201, "sfu.publication.started", passer, { source: "microphone", media_kind: "audio" });
      s.sfu(205, "sfu.publication.stopped", passer, { source: "microphone", media_kind: "audio", reason: "closed" });
      s.client(passer, 205, "call_stats", { ...HEALTHY, connection_id: passer.connection, window_ms: 4000, send_bitrate_kbps: 500, recv_bitrate_kbps: undefined });
      return s.build();
    },
    ...HARMLESS,
  },

  // Sound that arrived and decoded to silence
  {
    name: "missed: a shared screen with no sound playing is no fault",
    build: () => hearing({ tracks: { screen_audio: () => TALKS, screen: () => 900 }, listeners: { guest: () => ({ ...FLOWS, tracks: [sound(TALKS, 0, "screen_audio"), picture(900, "screen")] }) }, more: (s, { guest }) => wrote(s, guest, 60) }),
    ...HARMLESS,
  },
  {
    name: "missed: a shared screen whose sound only others heard is silent",
    build: () =>
      hearing({
        tracks: { screen_audio: () => TALKS, screen: () => 900 },
        listeners: Object.fromEntries(
          [
            ["guest", 0],
            ["other", LOUD],
          ].map(([person, energy]) => [person, () => ({ ...FLOWS, tracks: [sound(TALKS, energy, "screen_audio"), picture(900, "screen")] })]),
        ),
        more: (s, { guest }) => wrote(s, guest, 60),
      }),
    ...broken("audio_silent"),
  },
  {
    name: "missed: a quiet microphone decodes to silence and is no fault",
    build: () => hearing({ tracks: { microphone: () => QUIET, camera: () => 900 }, listeners: { guest: () => ({ ...FLOWS, tracks: [sound(QUIET, 0), picture(900)] }) }, more: (s, { guest }) => wrote(s, guest, 60) }),
    ...HARMLESS,
  },
  {
    name: "missed: a microphone that sends all the time and decodes to silence is silent",
    build: () => hearing({ tracks: { microphone: () => TALKS, camera: () => 900 }, listeners: { guest: () => ({ ...FLOWS, tracks: [sound(TALKS, 0), picture(900)] }) }, more: (s, { guest }) => wrote(s, guest, 60) }),
    ...broken("audio_silent"),
  },
  {
    // A volume turned down to nothing decodes every track to zero.
    name: "missed: a listener who turned the sound off is no fault",
    build: () => wentSilent(LOUD),
    expect: [{ kind: "audio_silent", level: "note", who: "guest", side: "client" }],
  },
  { name: "missed: a listener who takes part and stops hearing is silent", build: () => wentSilent(LOUD, (s, { guest }) => wrote(s, guest, 300)), ...broken("audio_silent"), only: true },
  { name: "missed: a listener whose sound never worked is silent", build: () => wentSilent(0), ...broken("audio_silent"), only: true },

  // A trickle of video, because there was no more of it
  {
    // A browser fills a quiet link with copies of what it already sent. The node counts them as repairs that it never asked for.
    name: "missed: a still slide whose publisher filled the link with copies is no fault",
    build: () => slide({ packets: () => 18, got: () => 8, again: 10, asked: 0 }),
    expect: [],
    mustNot: ["starved_viewer", "uplink_degraded"],
  },
  {
    name: "missed: a slide of which the node asked for as many packets again came over a bad uplink",
    build: () => slide({ packets: () => 18, got: () => 8, again: 10 }),
    expect: [
      { kind: "starved_viewer", level: "broken", who: "guest" },
      { kind: "uplink_degraded", level: "degraded", who: "host" },
    ],
  },
  {
    // The node counts the new slide in the row that ends inside the quiet stretch, and the viewer got it in the window before.
    name: "missed: a slide that changed just before a quiet stretch is no fault",
    build: () => slide({ packets: between(100, 110, 900, 10), got: between(90, 103, 900, 10) }),
    ...HARMLESS,
  },
  {
    name: "missed: a slide that changed in the middle of a quiet stretch and never arrived is starved",
    build: () => slide({ packets: between(200, 210, 900, 10), got: () => 10 }),
    ...broken("starved_viewer"),
  },
  {
    // The end of a camera that is then turned off fills one window of a quiet call.
    name: "missed: one window in which a camera's last pictures did not all arrive does not starve minutes of a quiet call",
    build: () => uplink(between(100, 120, 900, 40)),
    ...HARMLESS,
  },
  { name: "missed: an uplink that loses most of what is sent for minutes starves the viewer", build: () => uplink(between(100, 300, 900, 40)), ...broken("starved_viewer", { stage: "publishing" }) },
  {
    name: "missed: a camera the viewer's client never asked for is told as that",
    build: () =>
      hearing({
        tracks: { microphone: () => TALKS, camera: () => 900 },
        skips: ["camera"],
        listeners: { guest: between(100, 300, { ...FLOWS, recv_paused_videos: 0, recv_hidden_videos: 0, recv_bitrate_kbps: 38, tracks: [sound(TALKS, LOUD)] }, hears) },
      }),
    ...broken("starved_viewer", { side: "client", stage: "receiving" }),
  },

  // Video the node held back, and layers that do not send
  { name: "missed: a still slide that the node held back for a second at a time is no fault", build: () => heldBack({ paused: 1, packets: 40, got: 39 }), ...HARMLESS },
  { name: "missed: a slide that the node held back most of the time is starved", build: () => heldBack({ paused: 8, packets: 40, got: 39 }), ...broken("starved_viewer") },
  { name: "missed: a slide that the node held back is starved when the client lists no tracks", build: () => heldBack({ paused: 8, packets: 900 }), ...broken("starved_viewer") },
  { name: "missed: a camera with one of its two layers sending is starved at a seventh of it", build: () => layered(1), ...broken("starved_viewer") },
  { name: "missed: a camera's low layer is a seventh of two layers and is no fault", build: () => layered(2), ...HARMLESS },
];
