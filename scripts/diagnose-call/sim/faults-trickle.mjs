/**
 * Video that came at a trickle: a slide that hardly changes and has no more to send, next to pictures that were lost on the way and leave
 * the same low bitrate. See faults-lookalikes.mjs for what a pair is and faults.mjs for what a fault states.
 */
import { between, broken, FLOWS, HARMLESS, hearing, hears, LOUD, ofSeat, picture, sends, sound, subscribes, TALKS } from "./faults-missed.mjs";
import { HEALTHY, scenario, settle } from "./timeline.mjs";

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

/** The guest watches the host's screen at a trickle from 100 s to `until`: the node takes in `packets(second)` every 10 s and the guest's client counts `got(second)`. */
const slide = ({ packets, got, until = 300, ...repairs }) => {
  const s = scenario();
  const [host, guest] = [s.seat("host", { role: "host" }), s.seat("guest", { at: 1 })];
  settle(s, host, () => ({ ...HEALTHY, send_bitrate_kbps: 90 }), { publishes: false });
  const seen = (second) => ({ ...FLOWS, recv_height: 1080, recv_paused_videos: 0, recv_hidden_videos: 0, freeze_ms: 7500, recv_bitrate_kbps: Math.max(1, got(second) * 0.8), tracks: [picture(got(second), "screen")] });
  settle(s, guest, (second) => (second > 100 && second < until ? seen(second) : { ...FLOWS, tracks: [picture(got(second), "screen")] }), { publishes: false });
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

export const TRICKLES = [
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
    name: "missed: a stretch of 40 s in which the viewer gets less than half of every window is starved",
    build: () => slide({ packets: () => 100, got: between(100, 140, 45, 100), until: 140 }),
    ...broken("starved_viewer"),
  },
  {
    // The node counts the move in the row from 110 to 120 s, and the viewer in the window from 103 to 113 s.
    name: "missed: a pointer that moved as a quiet stretch began is no fault",
    build: () => slide({ packets: between(110, 120, 110, 2), got: between(103, 104, 110, 2) }),
    ...HARMLESS,
  },
  {
    // What ends a quiet stretch on either side lies at its edges, so the node counts both slides inside it and the viewer neither.
    name: "missed: a quiet stretch between two slides that both arrived is no fault",
    build: () => slide({ packets: (second) => between(100, 110, 900, between(300, 310, 900, 10)(second))(second), got: (second) => between(90, 103, 900, between(300, 310, 900, 10)(second))(second) }),
    ...HARMLESS,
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
