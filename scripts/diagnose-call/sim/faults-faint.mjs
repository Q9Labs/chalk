/** A Participant whose voice arrived very faint, next to the ones a rule must not take for it. See faults-lookalikes.mjs for what a pair is. */
import { HEALTHY, scenario, settle } from "./timeline.mjs";

/** A two-person call in which the node wrote `level(second)` for the host's microphone, or no level when it is undefined. */
function speaking(level) {
  const s = scenario();
  const host = s.seat("host", { role: "host" });
  settle(s, host, () => HEALTHY, { publishes: false });
  settle(s, s.seat("guest", { at: 1 }), () => HEALTHY);
  s.sfu(3, "sfu.publication.started", host, { source: "microphone", media_kind: "audio" });
  for (let second = 10; second <= 600; second += 10) {
    const voice = level(second);
    s.sfu(second, "sfu.media.ingress", host, { source: "microphone", media_kind: "audio", mid: "0", packets: second * 50, bytes: second * 5000, lost: 0, repaired: 0, held: false, final: false, ...(voice === undefined ? {} : { voice_dbov: voice }) });
  }
  return s.build();
}
const NO_FAULT = { expect: [], mustNot: ["faint_voice"] };

export const FAINT_VOICES = [
  { name: "faint: a host whose voice stays far below normal", build: () => speaking((second) => (second % 30 ? -46 : -41)), expect: [{ kind: "faint_voice", level: "degraded", who: "host", side: "client", stage: "publishing" }] },
  { name: "faint: a normal voice is no fault", build: () => speaking(() => -23), ...NO_FAULT },
  { name: "faint: a host who speaks up for a third of the class is no fault", build: () => speaking((second) => (second % 30 ? -46 : -24)), ...NO_FAULT },
  { name: "faint: a few faint words are too little to judge", build: () => speaking((second) => (second <= 50 ? -46 : undefined)), ...NO_FAULT },
  { name: "faint: a node that writes no level says nothing", build: () => speaking(() => undefined), ...NO_FAULT },
];
