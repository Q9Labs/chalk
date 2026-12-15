import { describe, expect, it } from "vitest";
import type { Participant } from "../participant-grid/ParticipantGrid";
import { EMPTY_SEATING, planSeating, SEAT_PROTECT_MS, SPEECH_TO_SEAT_MS, type SeatingState } from "./pop-out-seating";

const person = (id: string, extra: Partial<Participant> = {}): Participant => ({ id, displayName: id.toUpperCase(), ...extra });
const room = (...ids: string[]) => ids.map((id) => person(id));
const ids = (people: readonly Participant[]) => people.map((tile) => tile.id);
const speak = (people: readonly Participant[], id: string) => people.map((tile) => (tile.id === id ? { ...tile, isSpeaking: true } : tile));

/** Runs the plan at each time in turn, carrying its state, and returns the last plan. */
function at(people: readonly Participant[], count: number, times: readonly number[], start: SeatingState = EMPTY_SEATING) {
  let state = start;
  let plan = planSeating(state, people, count, times[0] ?? 0);
  for (const now of times) {
    plan = planSeating(state, people, count, now);
    state = plan.state;
  }
  return plan;
}

describe("planSeating", () => {
  it("seats everyone in join order when they fit, and nobody moves while they speak", () => {
    const people = room("a", "b", "c");
    expect(ids(at(people, 4, [0]).seated)).toEqual(["a", "b", "c"]);
    expect(ids(at(speak(people, "c"), 4, [0, 5000]).seated)).toEqual(["a", "b", "c"]);
  });

  it("fills the seats with camera-on people first, then join order, and lists the rest as hidden", () => {
    const people = [person("a"), person("b", { isVideoEnabled: true }), person("c"), person("d", { isVideoEnabled: true }), person("e")];
    const plan = at(people, 4, [0]);
    expect(ids(plan.seated)).toEqual(["b", "d", "a", "c"]);
    expect(ids(plan.hidden)).toEqual(["e"]);
  });

  it("brings a hidden speaker in only after 700ms of speech, into the least important seat, in place", () => {
    const quiet = at(room("a", "b", "c", "d", "e"), 4, [0]);
    const talking = speak(room("a", "b", "c", "d", "e"), "e");
    const early = planSeating(quiet.state, talking, 4, 1000);
    expect(ids(early.seated)).toEqual(["a", "b", "c", "d"]);
    expect(early.wakeInMs).toBe(SPEECH_TO_SEAT_MS);
    const later = planSeating(early.state, talking, 4, 1000 + SPEECH_TO_SEAT_MS);
    // "d" joined last and has never spoken, so its seat is the one that changes; the others keep their places.
    expect(ids(later.seated)).toEqual(["a", "b", "c", "e"]);
    expect(ids(later.hidden)).toEqual(["d"]);
  });

  it("ignores a short burst of speech", () => {
    const people = room("a", "b", "c");
    const before = at(people, 2, [0]);
    const blip = planSeating(before.state, speak(people, "c"), 2, 100);
    const after = planSeating(blip.state, people, 2, 100 + SPEECH_TO_SEAT_MS);
    expect(ids(after.seated)).toEqual(["a", "b"]);
    expect(after.wakeInMs).toBeUndefined();
  });

  it("protects a newly promoted speaker for 3s before another hidden speaker can take a seat from them", () => {
    const people = room("a", "b", "c", "d");
    const start = at(people, 2, [0]);
    const cTalks = at(speak(people, "c"), 2, [0, SPEECH_TO_SEAT_MS], start.state);
    expect(ids(cTalks.seated)).toEqual(["a", "c"]);
    // "a" now speaks, so only "c"'s seat could go, and it was filled moments ago.
    const both = speak(speak(people, "d"), "a");
    const dWaits = at(both, 2, [1000, 1000 + SPEECH_TO_SEAT_MS], cTalks.state);
    expect(ids(dWaits.seated)).toEqual(["a", "c"]);
    expect(dWaits.wakeInMs).toBe(SPEECH_TO_SEAT_MS + SEAT_PROTECT_MS - (1000 + SPEECH_TO_SEAT_MS));
    const dSits = planSeating(dWaits.state, both, 2, SPEECH_TO_SEAT_MS + SEAT_PROTECT_MS);
    expect(ids(dSits.seated)).toEqual(["a", "d"]);
  });

  it("gives a raised hand a seat at once, and keeps the earliest hands first", () => {
    const people = room("a", "b", "c", "d");
    const start = at(people, 2, [0]);
    const hands = people.map((tile) => (tile.id === "d" ? { ...tile, isHandRaised: true, handRaiseOrder: 1 } : tile.id === "c" ? { ...tile, isHandRaised: true, handRaiseOrder: 2 } : tile));
    const plan = planSeating(start.state, hands, 2, 10);
    // "d" raised first and takes the later joiner's seat; "c" takes the other.
    expect(ids(plan.seated)).toEqual(["c", "d"]);
    expect(plan.wakeInMs).toBeUndefined();
  });

  it("does not move anyone when the room is silent", () => {
    const people = room("a", "b", "c", "d", "e");
    const start = at(people, 2, [0]);
    expect(ids(at(people, 2, [1000, 60_000], start.state).seated)).toEqual(ids(start.seated));
  });

  it("drops the least important seat when the window loses one, and frees the seat of someone who left", () => {
    const people = [person("a"), person("b", { isVideoEnabled: true }), person("c")];
    const start = at(people, 3, [0]);
    expect(ids(planSeating(start.state, people, 2, 10).seated)).toEqual(["a", "b"]);
    const four = [...people, person("d")];
    const full = at(four, 3, [0]);
    expect(
      ids(
        planSeating(
          full.state,
          four.filter((tile) => tile.id !== "a"),
          3,
          10,
        ).seated,
      ),
    ).toEqual(["b", "c", "d"]);
  });
});
