import { useMemo, useRef } from "react";

import type { Participant, TileFocus } from "../components/participant-grid/ParticipantGrid";

function sameFields<T extends object>(left: T, right: T, same: (left: unknown, right: unknown, key: keyof T) => boolean): boolean {
  const keys = Object.keys(left) as (keyof T)[];
  return keys.length === Object.keys(right).length && keys.every((key) => same(left[key], right[key], key));
}

/** Focus is the one field that arrives as a new object with every update; tracks and actions keep their identity. */
function sameParticipant(left: Participant, right: Participant): boolean {
  return sameFields(left, right, (before, after, key) => Object.is(before, after) || (key === "focus" && before !== undefined && after !== undefined && sameFields(before as TileFocus, after as TileFocus, Object.is)));
}

/** The next list with last time's object for each person who did not change, and last time's list when nobody did. */
export function keepUnchanged(previous: readonly Participant[], next: readonly Participant[]): readonly Participant[] {
  const known = new Map(previous.map((participant) => [participant.id, participant]));
  const kept = next.map((participant) => {
    const before = known.get(participant.id);
    return before && sameParticipant(before, participant) ? before : participant;
  });
  return kept.length === previous.length && kept.every((participant, index) => participant === previous[index]) ? previous : kept;
}

/**
 * The client rebuilds everyone on every update, whoever changed. This keeps each person's object until something about
 * them changes, so one person muting renders one tile.
 */
export function useStableParticipants(participants: readonly Participant[]): readonly Participant[] {
  const previous = useRef(participants);
  // An abandoned render may leave its list here. That is safe, because an object is only reused when every field matches.
  return useMemo(() => (previous.current = keepUnchanged(previous.current, participants)), [participants]);
}
