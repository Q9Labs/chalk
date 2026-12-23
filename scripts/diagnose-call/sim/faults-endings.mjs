/**
 * How a seat that vanished ended: a person who closed the page, or ended it while it was out of sight, next to a call that was lost and
 * looks the same to the node and the database. See faults-lookalikes.mjs for what a pair is and faults.mjs for what a fault states.
 */
import { HEALTHY, scenario, settle } from "./timeline.mjs";

/** The seconds at which the guest's media stops, the node gives up on its connection, and the database expires its presence. */
const [STOPS, GIVEN_UP, EXPIRED] = [200, 219, 320];

/** A two-person call whose guest vanishes at `STOPS`. `ending` adds what its client and Sync said of it. */
function vanishing(ending) {
  const s = scenario();
  settle(s, s.seat("host", { role: "host" }));
  const guest = s.seat("guest", { at: 1, left: null });
  settle(s, guest, (second) => (second < STOPS ? HEALTHY : null), { publishes: false, until: GIVEN_UP, close: { outcome: "dropped", cause: "peer_failed", disconnects: 1, outage_ms: 14_000 } });
  s.sfu(STOPS + 5, "sfu.peer.state", guest, { state: "disconnected" });
  s.sfu(GIVEN_UP, "sfu.peer.state", guest, { state: "failed" });
  s.journey(guest, EXPIRED, "participant.connection_expired", { expiry_path: "lease", last_seen_age_ms: (EXPIRED - STOPS) * 1000 });
  Object.assign(guest, { left: EXPIRED, reason: "connection_expired" });
  ending(s, guest);
  return s.build();
}

const page = (s, seat, at, state) => s.client(seat, at, "platform_changed", { platform_state: state });
const lastWord = (s, seat, at, reason) => s.record(seat, at, "client.call_ended", { end_reason: reason });
/** Sync's word on why a socket closed, `pinged` ms after the client's last ping. A client that is up pings about once a second. */
const socketClosed = (s, seat, at, reason, pinged = 300) => s.socket(seat, at, "sync.socket.closed", { sync_close_reason: reason, socket_phase: "live", heartbeat_gap_ms: pinged });

const vanished = (level) => ["dropped", "connection_expired"].map((kind) => ({ kind, level, who: "guest" }));
const WENT = { expect: vanished("note") };
const LOST = { expect: vanished("broken") };

/** The guest's seat is made and its media session registered, and the session never connects. `then` adds what else was seen. */
function unconnected(then) {
  const s = scenario();
  settle(s, s.seat("host", { role: "host" }));
  const spare = s.seat("guest", { at: 1, joined: null, left: 40 });
  s.sfu(1.5, "sfu.session.registered", spare);
  s.sfu(31.5, "sfu.session.closed", spare, { outcome: "never_connected", cause: "never_connected", connected: false, lifetime_ms: 30_000 });
  s.session(spare, 31.5, { outcome: "never_connected", cause: "never_connected", connected: false, lifetime_ms: 30_000, connect_ms: null });
  then(s, spare);
  return s.build();
}

export const ENDINGS = [
  {
    name: "ending: a person who closed the page is no fault",
    build: () =>
      vanishing((s, guest) => {
        lastWord(s, guest, STOPS - 0.2, "page_closed");
        socketClosed(s, guest, STOPS, "client_closed");
      }),
    ...WENT,
  },
  {
    name: "ending: a page closed after its call had died lost the call",
    build: () => vanishing((s, guest) => lastWord(s, guest, 260, "page_closed")),
    ...LOST,
  },
  {
    name: "ending: a page closed while it was trying to reconnect lost the call",
    build: () =>
      vanishing((s, guest) => {
        s.client(guest, STOPS - 8, "state_changed", { state: "reconnecting" });
        lastWord(s, guest, STOPS - 0.2, "page_closed");
      }),
    ...LOST,
  },
  {
    // A phone that ends the app, or a browser that discards the tab, gives the page no time to say so.
    name: "ending: a page that ended out of sight and never came back is no fault",
    build: () =>
      vanishing((s, guest) => {
        page(s, guest, 100, "hidden");
        socketClosed(s, guest, STOPS, "transport_error");
      }),
    ...WENT,
  },
  {
    name: "ending: a page out of sight whose network went away lost the call",
    build: () =>
      vanishing((s, guest) => {
        page(s, guest, 100, "hidden");
        socketClosed(s, guest, STOPS + 45, "timeout", 90_000);
      }),
    ...LOST,
  },
  {
    // The network cut the socket of a page that was still up: it went on sending media until the network failed for that too.
    name: "ending: a page out of sight whose socket broke while its media went on lost the call",
    build: () =>
      vanishing((s, guest) => {
        page(s, guest, 100, "hidden");
        socketClosed(s, guest, STOPS - 15, "transport_error");
      }),
    ...LOST,
  },
  {
    // The proxy in front of Sync cuts the socket of a client that it has not heard from for a while.
    name: "ending: a page out of sight whose pings stopped before its socket broke lost the call",
    build: () =>
      vanishing((s, guest) => {
        page(s, guest, 100, "hidden");
        socketClosed(s, guest, STOPS + 3, "transport_error", 12_000);
      }),
    ...LOST,
  },
  {
    // A phone lets an app that went to the background run for some seconds more.
    name: "ending: an app that closed its socket as it went to the background is no fault",
    build: () =>
      vanishing((s, guest) => {
        page(s, guest, STOPS - 8, "background");
        socketClosed(s, guest, STOPS - 6, "client_closed");
      }),
    ...WENT,
  },
  {
    name: "ending: a page out of sight that closed its socket and sent media for a minute after it lost the call",
    build: () =>
      vanishing((s, guest) => {
        page(s, guest, 100, "hidden");
        socketClosed(s, guest, STOPS - 60, "client_closed");
      }),
    ...LOST,
  },
  {
    name: "ending: a page in sight that ended without a word lost the call",
    build: () => vanishing((s, guest) => socketClosed(s, guest, STOPS, "transport_error")),
    ...LOST,
  },
  {
    // iOS froze the app in the background. Its person came back to it and found the call gone.
    name: "ending: a person who came back to a dead call lost the call",
    build: () =>
      vanishing((s, guest) => {
        page(s, guest, 100, "background");
        socketClosed(s, guest, STOPS, "transport_error");
        page(s, guest, 400, "foreground");
      }),
    ...LOST,
  },
  {
    name: "ending: a page out of sight whose client gave up on the connection lost the call",
    build: () =>
      vanishing((s, guest) => {
        page(s, guest, 100, "hidden");
        lastWord(s, guest, STOPS - 0.2, "connection_lost");
        socketClosed(s, guest, STOPS, "client_closed");
      }),
    ...LOST,
  },
  {
    // The person opened the page again before the node and the database had closed the dead seat.
    name: "ending: a person who opened the page again recovered",
    build: () =>
      vanishing((s, guest) => {
        page(s, guest, 100, "hidden");
        socketClosed(s, guest, STOPS, "transport_error");
        settle(s, s.seat("guest", { at: 210 }));
      }),
    expect: vanished("degraded").map((one) => ({ ...one, recovered: true })),
  },

  // A media session that never connected
  {
    name: "ending: a seat no browser opened, whose person got in on another, is no fault",
    build: () => unconnected((s) => settle(s, s.seat("guest", { at: 4 }))),
    expect: [{ kind: "never_connected", level: "note", who: "guest" }],
  },
  {
    name: "ending: a seat no browser opened, whose person never came, is told once",
    build: () => unconnected(() => {}),
    expect: [
      { kind: "never_connected", level: "note", who: "guest" },
      { kind: "never_arrived", level: "degraded", who: "guest" },
    ],
    headline: "never_arrived",
  },
  {
    name: "ending: a seat whose browser reached the node and never connected failed",
    build: () =>
      unconnected((s, spare) => {
        s.sfu(2, "sfu.peer.state", spare, { state: "connecting" });
        s.sfu(31, "sfu.peer.state", spare, { state: "failed" });
      }),
    expect: [{ kind: "never_connected", level: "broken", who: "guest" }],
  },
];
