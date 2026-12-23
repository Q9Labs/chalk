/**
 * A Participant whose client sent nothing: a person who had everything off, next to one whose microphone or screen was on and dead.
 * See faults-lookalikes.mjs for what a pair is and faults.mjs for what a fault states.
 */
import { HEALTHY, scenario, settle } from "./timeline.mjs";

/** The stretch, in seconds, in which the host's client sends nothing. */
const [FROM, TO] = [100, 300];

/**
 * A two-person call in which the host's client sends nothing from `FROM` to `TO`. `rows` are the node's rows of the host's sources and
 * the client's own, and `sources` gives the packets of each source that the node counted by a second. `moved` leaves out rows of the
 * seconds in which the node had nothing to count.
 */
function quietHost({ sources, rows, moved = () => true }) {
  const s = scenario();
  const host = s.seat("host", { role: "host" });
  settle(s, host, (second) => ({ ...HEALTHY, send_bitrate_kbps: second >= FROM && second < TO ? 0 : 40 }), { publishes: false });
  settle(s, s.seat("guest", { at: 1 }), () => HEALTHY);
  for (const [source, packets] of Object.entries(sources)) {
    const media_kind = source === "screen" ? "video" : "audio";
    s.sfu(3, "sfu.publication.started", host, { source, media_kind });
    for (let second = 10; second <= 600; second += 10) if (moved(second)) s.sfu(second, "sfu.media.ingress", host, { source, media_kind, mid: media_kind, packets: packets(second), bytes: packets(second) * 100, lost: 0, repaired: 0, held: false, final: second === 600 });
  }
  rows((second, event, source, fields = {}) => s.sfu(second, `sfu.publication.${event}`, host, { source, media_kind: source === "screen" ? "video" : "audio", ...fields }), s, host);
  return s.build();
}

/** A counter that grows by `rate` a second and stands still while the host's client sends nothing. */
const stopping = (rate) => (second) => rate * (Math.min(second, FROM) + Math.max(0, second - TO));
/** A muted host who shared a screen until 80 s and shares another from `FROM` on, of which the node counts `packets` once. Each share has its own media section. */
const sharesTwice = (packets) =>
  quietHost({
    sources: { microphone: stopping(50) },
    rows(publication, s, host) {
      publication(FROM, "held", "microphone", { held: true });
      const counted = (second, mid, total) => s.sfu(second, "sfu.media.ingress", host, { source: "screen", media_kind: "video", mid, packets: total, bytes: total * 1000, lost: 0, repaired: 0, held: false, final: false });
      publication(20, "started", "screen");
      for (let second = 30; second <= 80; second += 10) counted(second, "4", second * 10);
      publication(80, "stopped", "screen", { reason: "closed" });
      publication(FROM, "started", "screen");
      counted(FROM + 10, "5", packets);
    },
  });
const NO_FAULT = { expect: [], mustNot: ["publisher_silent", "media_silence"] };
const SILENT = { expect: [{ kind: "publisher_silent", level: "broken", who: "host", side: "client", stage: "publishing" }] };

export const SILENT_PUBLISHERS = [
  {
    // The mobile apps close the microphone when a person turns it off. The web app holds it.
    name: "silent: a person who turned the microphone off is no fault",
    build: () =>
      quietHost({
        sources: { microphone: stopping(50) },
        rows(publication) {
          publication(FROM + 5, "stopped", "microphone", { reason: "closed" });
          publication(TO, "started", "microphone");
        },
      }),
    ...NO_FAULT,
  },
  {
    // Its counter stood still for the minutes it was off, which says nothing of the seconds it was on.
    name: "silent: a microphone that was off for minutes and on for a few seconds of speech is no fault",
    build: () =>
      quietHost({
        sources: { microphone: (second) => stopping(50)(second) + (second >= 250 ? 80 : 0) },
        moved: (second) => second <= FROM || second === 250 || second > TO,
        rows(publication) {
          publication(FROM, "held", "microphone", { held: true });
          publication(TO - 60, "held", "microphone", { held: false });
          publication(TO - 52, "held", "microphone", { held: true });
          publication(TO, "held", "microphone", { held: false });
        },
      }),
    ...NO_FAULT,
  },
  {
    name: "silent: a microphone that was turned on again and sent nothing is dead",
    build: () =>
      quietHost({
        sources: { microphone: stopping(50) },
        rows(publication) {
          publication(FROM + 5, "stopped", "microphone", { reason: "closed" });
          publication(FROM + 60, "started", "microphone");
        },
      }),
    ...SILENT,
  },
  {
    // The connection was down when they pressed the button, so the node only saw the microphone end with its session.
    name: "silent: a person who turned the microphone off while they were reconnecting is no fault",
    build: () =>
      quietHost({
        sources: { microphone: stopping(50) },
        rows(publication, s, host) {
          s.client(host, FROM - 1, "media_intent", { source: "microphone", action: "mute" });
          publication(FROM, "stopped", "microphone", { reason: "session_closed" });
          publication(TO, "started", "microphone");
        },
      }),
    ...NO_FAULT,
  },
  {
    name: "silent: a microphone that never came back after its session ended is dead",
    build: () =>
      quietHost({
        sources: { microphone: stopping(50) },
        rows(publication) {
          publication(FROM, "stopped", "microphone", { reason: "session_closed" });
          publication(TO, "started", "microphone");
        },
      }),
    ...SILENT,
  },
  {
    name: "silent: a muted person whose shared screen does not change is no fault",
    build: () => quietHost({ sources: { microphone: stopping(50), screen: stopping(10) }, rows: (publication) => publication(FROM, "held", "microphone", { held: true }) }),
    ...NO_FAULT,
  },
  {
    name: "silent: a shared screen of which no picture ever arrived is dead",
    build: () => quietHost({ sources: { microphone: stopping(50), screen: () => 0 }, rows: (publication) => publication(FROM, "held", "microphone", { held: true }) }),
    ...SILENT,
  },
  { name: "silent: a second shared screen of which no picture ever arrived is dead, whatever the first one sent", build: () => sharesTwice(0), ...SILENT },
  { name: "silent: a second shared screen that arrived once and does not change is no fault", build: () => sharesTwice(30), ...NO_FAULT },
  {
    // What reached the node outranks what the client counted.
    name: "silent: a quiet microphone whose keep-alives reach the node is no fault",
    build: () => quietHost({ sources: { microphone: (second) => stopping(50)(second) + 2.5 * Math.min(TO - FROM, Math.max(0, second - FROM)) }, rows: () => {} }),
    ...NO_FAULT,
  },
  {
    name: "silent: a microphone that is on and sends less than keep-alives is dead",
    build: () => quietHost({ sources: { microphone: stopping(50) }, rows: () => {} }),
    ...SILENT,
  },
];
