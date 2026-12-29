/** Blocked microphones: a call nobody could be heard in, next to the people who never meant to speak. See faults.mjs for what a fault states. */
import { HEALTHY, scenario, settle } from "./timeline.mjs";
import { without } from "./transforms.mjs";

const NOTE = { kind: "mic_blocked", level: "note", who: "host", side: "client" };

/** A two-person call whose host's browser blocks the microphone. `speaks` says who sends media; `guest` is when the guest was there. */
function blocked({ speaks = [], guest: stay = { at: 1 } } = {}) {
  const s = scenario();
  const people = { host: s.seat("host", { role: "host" }), guest: s.seat("guest", stay) };
  for (const [name, seat] of Object.entries(people)) settle(s, seat, () => (speaks.length > 0 ? HEALTHY : { recv_bitrate_kbps: 0 }), { publishes: speaks.includes(name) });
  s.client(people.host, 1.5, "device_failed", { state: "joining", device_kind: "microphone", error_name: "NotAllowedError", permission_state: "denied" });
  return s.build();
}

export const QUIET = [
  {
    name: "microphone: a blocked one left the whole call silent",
    build: () => blocked(),
    expect: [{ kind: "nobody_heard", level: "degraded", who: null, side: "client" }, NOTE],
    mustNot: ["mic_denied_loop"],
  },
  {
    name: "microphone: a blocked one is a note while someone else talks",
    build: () => blocked({ speaks: ["guest"] }),
    expect: [NOTE],
    mustNot: ["nobody_heard"],
  },
  {
    name: "microphone: a block the person got past is nothing",
    build: () => blocked({ speaks: ["host", "guest"] }),
    expect: [],
    mustNot: ["mic_blocked", "nobody_heard"],
  },
  {
    name: "microphone: a block says nothing final while the node's rows are missing",
    build: () => without(blocked({ speaks: ["host", "guest"] }), "sfu"),
    expect: [],
    mustNot: ["mic_blocked", "nobody_heard"],
  },
  {
    name: "microphone: a blocked one where nobody else stayed a minute is a note",
    build: () => blocked({ guest: { at: 100, left: 130 } }),
    expect: [NOTE],
    mustNot: ["nobody_heard"],
  },
];
