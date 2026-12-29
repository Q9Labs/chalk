/** The Sync connection going silent under a call whose sound and video carry on. See faults.mjs for what a fault states. */
import { HEALTHY, scenario, settle } from "./timeline.mjs";

/** A two-person call. `quiet` names who goes silent for 12 s at 200 s; `media` is the host's media while silent. */
function silent({ quiet = ["host"], media = HEALTHY, old = false, late = 1, from = 180 } = {}) {
  const s = scenario();
  const people = { host: s.seat("host", { role: "host" }), guest: s.seat("guest", { at: 1 }) };
  for (const [name, seat] of Object.entries(people)) settle(s, seat, (/** @type {number} */ second) => (name === "host" && second >= from && second <= 220 ? media : HEALTHY));
  for (const name of quiet) {
    const seat = people[name];
    if (old) s.client(seat, 200, "sync_heartbeat_gap", { duration_ms: 40_000, heartbeat_gap_ms: 39_400 });
    else s.client(seat, 200, "sync_heartbeat_gap", { outcome: "failed", duration_ms: 12_000, attempt: 24, heartbeat_gap_ms: 12_100 }, { received: 200 + (name === "guest" ? late : 1) });
    s.sync(old ? 218 : 200.2, "sync.websocket.closed", seat, { protocol: "1", reason: "client_closed", socket_age_ms: 195_000, heartbeat_gap_ms: 480, ip_family: "ipv6", edge_location: "AMS" });
    s.sync(old ? 219 : 201.5, "sync.websocket.authenticated", seat, { ip_family: "ipv6", edge_location: "AMS" });
  }
  return s.build();
}

export const SYNC_SILENCES = [
  {
    name: "sync: one connection stops getting answers while sound and video carry on",
    build: () => silent(),
    expect: [{ kind: "sync_silent", level: "degraded", who: "host", side: "client" }],
    mustNot: ["media_silence", "connection_lost"],
  },
  {
    name: "sync: an older client's silence, which only Sync saw the end of",
    build: () => silent({ old: true }),
    expect: [{ kind: "sync_silent", level: "degraded", who: "host", side: "client" }],
  },
  {
    name: "sync: a silence is a note when sound and video stopped too",
    build: () => silent({ media: { ...HEALTHY, send_bitrate_kbps: 0, recv_bitrate_kbps: 0 } }),
    expect: [
      { kind: "media_silence", level: "broken", who: "host" },
      { kind: "publisher_silent", level: "broken", who: "host" },
      { kind: "sync_silent", level: "note", who: "host", side: "client" },
    ],
  },
  {
    name: "sync: an older client's media that stopped after its report is not said to have kept flowing",
    build: () => silent({ old: true, from: 200, media: { ...HEALTHY, send_bitrate_kbps: 0, recv_bitrate_kbps: 0 } }),
    expect: [
      { kind: "media_silence", level: "broken", who: "host" },
      { kind: "sync_silent", level: "note", who: "host", side: "client" },
    ],
  },
  {
    name: "sync: a silence while nothing measured the media does not say the media stopped",
    build: () => silent({ media: { ...HEALTHY, gap: "poll_failed" } }),
    expect: [{ kind: "sync_silent", level: "degraded", who: "host", side: "client" }],
  },
  {
    name: "sync: two people going silent together points at Sync, not at them, even when one report arrives late",
    build: () => silent({ quiet: ["host", "guest"], late: 45 }),
    expect: [
      { kind: "sync_silent", level: "degraded", who: "host", side: "unknown" },
      { kind: "sync_silent", level: "degraded", who: "guest", side: "unknown" },
    ],
  },
];
