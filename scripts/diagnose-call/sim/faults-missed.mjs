/**
 * Sound and pictures a viewer did not get: a gap in which there was nothing to miss, next to one that lost something and looks the same.
 * Video that came at a trickle is in faults-trickle.mjs.
 * See faults-lookalikes.mjs for what a pair is and faults.mjs for what a fault states.
 */
import { HEALTHY, scenario, settle } from "./timeline.mjs";

/** Packets a microphone sends every 10 s while its person talks, and while it is quiet and sends only keep-alives. */
export const TALKS = 500;
const QUIET = 25;
export const between = (from, to, inside, outside) => (second) => (second >= from && second < to ? inside : outside);

/** The node's rows of one track of `seat`, `packets(second)` of it every 10 s. `again` of them came a second time, of which the node had asked for `asked`. */
export function sends(s, seat, { source, kind = "audio", mid, packets, layers = 1, active = layers, again = 0, asked = again }) {
  s.sfu(3, "sfu.publication.started", seat, { source, media_kind: kind });
  for (let second = 10, total = 0; second <= 600; second += 10, total += packets(second - 10)) {
    const ticks = second / 10 - 1;
    s.sfu(second, "sfu.media.ingress", seat, { source, media_kind: kind, mid, packets: total, bytes: total * (kind === "video" ? 1000 : 100), lost: 0, repaired: ticks * again, nack_requested: ticks * asked, jitter_ms: 4, layers, layers_active: active, held: false, final: second === 600 });
  }
}

const MIDS = { microphone: "2", screen_audio: "3", screen: "4", camera: "5" };
export const ofSeat = (seat, source) => ({ publisher_id: seat.participant, source, media_kind: source === "microphone" || source === "screen_audio" ? "audio" : "video", mid: MIDS[source] });
export const subscribes = (s, viewer, seat, source, at = 3.5) => s.sfu(at, "sfu.subscription.started", viewer, ofSeat(seat, source));

/** What a client's stats list for a received track. */
export const sound = (packets, energy, source = "microphone") => ({ mid: MIDS[source], kind: "audio", packets, lost: 0, audio_energy: energy, playout: "playing" });
export const picture = (packets, source = "camera") => ({ mid: MIDS[source], kind: "video", packets, lost: 0 });
export const LOUD = 40;

/**
 * A call of people who listen to the host. The host sends what `tracks` says, and each listener takes every track of it. `listeners` gives
 * each one's stats, and `more` adds the rows a case is about.
 */
export function hearing({ tracks = { microphone: () => TALKS }, listeners, kbps = () => 40, more = () => {}, skips = [] }) {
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

export const FLOWS = { ...HEALTHY, send_bitrate_kbps: undefined };
export const hears = { ...FLOWS, tracks: [sound(TALKS, LOUD), picture(900)] };
const NOTHING = { ...FLOWS, recv_bitrate_kbps: 0, recv_height: 0, tracks: [] };
const stuck = (s, seat, at, state = "announced") => s.client(seat, at, "audio_receive_stuck", { source: "microphone", receive_state: state, duration_ms: 12_000 });
const wrote = (s, seat, at) => s.client(seat, at, "chat_send", { outcome: "accepted" });

/** A guest who gets `before` packets of the host's microphone in each window from 100 s on, 300 of the 500 in the one that begins at `at`, and all of them after it. */
const playsFrom = (at, before) => (second) => (second < 100 || second > at ? hears : { ...FLOWS, tracks: [sound(second < at ? before : 300, second < at && before === 0 ? 0 : LOUD), picture(900)] });

/** The host's sound arrives, and the page finds no audio element that plays it. */
const unseen = { ...FLOWS, tracks: [{ ...sound(TALKS, 0), playout: "unknown" }] };

/** The telemetry source of a page that was loaded again. */
const RELOADED = "5e00e7e7-0000-4000-8000-0000000000ff";

/** A guest whose browser refused to play the host at 40 s, whose stats go on as `then(second)` from 60 s, and whose client reports the track stuck at 125 s. */
const refusedAt40 = (then, { reload = false } = {}) => ({
  listeners: { guest: (second) => (second < 60 ? { ...FLOWS, tracks: [{ ...sound(TALKS, 0), playout: "paused" }] } : then(second)) },
  more(s, { guest }) {
    s.client(guest, 40, "audio_receive_stuck", { source: "microphone", receive_state: "element_bound", play_result: "NotAllowedError", duration_ms: 10_000 });
    if (reload) Object.assign(guest, { source: RELOADED, made: 100 });
    stuck(s, guest, 125, "bytes_flowing");
  },
});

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
export const HARMLESS = { expect: [], mustNot: [...AUDIO, "starved_viewer"] };
export const broken = (kind, more = {}) => ({ expect: [{ kind, level: "broken", who: "guest", ...more }] });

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
  {
    // The report is sent at 125 s, in the middle of the stats window in which the sound began.
    name: "missed: a track that began to play just after the report was stuck until then",
    build: () => hearing({ listeners: { guest: playsFrom(123, 0) }, more: (s, { guest }) => stuck(s, guest, 125) }),
    ...broken("audio_stuck"),
  },
  {
    name: "missed: a track that stopped for a moment around the report is no fault",
    build: () => hearing({ listeners: { guest: playsFrom(123, TALKS) }, more: (s, { guest }) => stuck(s, guest, 125) }),
    expect: [{ kind: "audio_stuck", level: "note", who: "guest" }],
  },
  {
    // Its packets arrive, and the page cannot say that anything plays them.
    name: "missed: a track that arrives and that no audio element is known to play is stuck",
    build: () => hearing({ listeners: { guest: between(90, 140, unseen, hears) }, more: (s, { guest }) => stuck(s, guest, 125, "bytes_flowing") }),
    ...broken("audio_stuck", { side: "client" }),
  },
  {
    // The page has played nothing since the browser refused, so the later report tells of the same silence.
    name: "missed: a track reported stuck on a page nobody has clicked is told once",
    build: () => hearing(refusedAt40(() => unseen)),
    expect: [{ kind: "autoplay_blocked", level: "note", who: "guest" }],
    mustNot: AUDIO,
  },
  {
    // The browser refused the page before the reload, which says nothing of a track that the new page does not play.
    name: "missed: a track reported stuck after a reload is not the old page's refusal",
    build: () => hearing(refusedAt40(() => unseen, { reload: true })),
    ...broken("audio_stuck", { side: "client" }),
  },
  {
    name: "missed: a track reported stuck after the page had played sound again is stuck",
    build: () => hearing(refusedAt40(between(60, 100, hears, unseen))),
    ...broken("audio_stuck", { side: "client" }),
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
];
