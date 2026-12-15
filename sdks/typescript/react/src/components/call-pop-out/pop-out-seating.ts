import type { Participant } from "../participant-grid/ParticipantGrid";

/** Someone hidden must speak this long before they take a seat, so a cough or a "mm" doesn't reshuffle the window. */
export const SPEECH_TO_SEAT_MS = 700;
/** A person just given a seat keeps it this long, so two people trading words don't swap seats on every sentence. */
export const SEAT_PROTECT_MS = 3000;

export interface SeatingState {
  /** Who sits where, by seat index. */
  readonly seats: readonly string[];
  /** When each person currently speaking started. */
  readonly speakingSince: ReadonlyMap<string, number>;
  /** When each person last spoke, for "recent speakers". */
  readonly lastSpoke: ReadonlyMap<string, number>;
  /** When each seat holder was last brought in, for the protection window. */
  readonly seatedAt: ReadonlyMap<string, number>;
}

export const EMPTY_SEATING: SeatingState = { seats: [], speakingSince: new Map(), lastSpoke: new Map(), seatedAt: new Map() };

export interface SeatingPlan {
  readonly state: SeatingState;
  /** The people seated, in seat order. */
  readonly seated: readonly Participant[];
  /** Everyone else, for the "+N" count and its raised hands. */
  readonly hidden: readonly Participant[];
  /** When to look again: someone hidden is part way to a seat, or a protected seat is about to open. */
  readonly wakeInMs?: number;
}

const speaking = (person: Participant) => person.isActiveSpeaker === true || (person.isSpeaking === true && person.isMuted !== true);

/**
 * Who sits in the window's seats. When everyone fits they keep the call's join order and a speaking ring marks the speaker;
 * nobody moves. When people are hidden, seats only change for a reason: a raised hand takes a seat at once, and a hidden
 * person who keeps speaking for {@link SPEECH_TO_SEAT_MS} takes the seat of whoever matters least right now, in place, unless
 * that seat was filled in the last {@link SEAT_PROTECT_MS}. Silence never moves anyone.
 */
export function planSeating(previous: SeatingState, people: readonly Participant[], count: number, now: number): SeatingPlan {
  const speakingSince = new Map<string, number>();
  const lastSpoke = new Map(previous.lastSpoke);
  for (const person of people) {
    if (speaking(person)) {
      speakingSince.set(person.id, previous.speakingSince.get(person.id) ?? now);
      lastSpoke.set(person.id, now);
    }
  }
  const byId = new Map(people.map((person) => [person.id, person]));
  const order = new Map(people.map((person, index) => [person.id, index]));
  const seatedAt = new Map([...previous.seatedAt].filter(([id]) => byId.has(id)));
  const rank = (person: Participant) => priority(person, lastSpoke, order);
  const take = (seats: string[], index: number, id: string) => {
    seats[index] = id;
    seatedAt.set(id, now);
  };

  if (people.length <= count) {
    const seats = people.map((person) => person.id);
    return finish({ seats, speakingSince, lastSpoke, seatedAt }, byId, people);
  }

  // Keep everyone still here in their seat; fill empty seats, and drop the least important when the window shrank.
  const seats = previous.seats.filter((id) => byId.has(id));
  const byPriority = [...people].sort((a, b) => compare(rank(a), rank(b)));
  // Filling an empty seat is not a promotion, so it starts no protection.
  for (const person of byPriority) if (seats.length < count && !seats.includes(person.id)) seats.push(person.id);
  while (seats.length > count) {
    const weakest = weakestSeat(seats, byId, rank, () => true);
    seats.splice(weakest, 1);
  }

  let wakeInMs: number | undefined;
  const wake = (inMs: number) => (wakeInMs = Math.min(wakeInMs ?? inMs, inMs));
  const protectedFor = (id: string) => (seatedAt.get(id) ?? -Infinity) + SEAT_PROTECT_MS - now;
  const busy = (id: string) => {
    const person = byId.get(id);
    return !person || speaking(person);
  };
  const promote = (person: Participant, replaceable: (id: string) => boolean) => {
    const index = weakestSeat(seats, byId, rank, (id) => protectedFor(id) <= 0 && replaceable(id));
    if (index >= 0) return take(seats, index, person.id);
    // Every seat it could take is protected for now: look again when the first protection ends.
    const ends = seats
      .filter(replaceable)
      .map(protectedFor)
      .filter((ms) => ms > 0);
    if (ends.length > 0) wake(Math.min(...ends));
  };
  // Raised hands take a seat at once, oldest first, from someone who is neither speaking nor holding up a hand.
  for (const person of byPriority) if (person.isHandRaised && !seats.includes(person.id)) promote(person, (id) => !busy(id) && byId.get(id)?.isHandRaised !== true);
  // Then someone hidden who has kept speaking, into the seat of whoever matters least and is not speaking.
  for (const person of byPriority) {
    const since = speakingSince.get(person.id);
    if (since === undefined || seats.includes(person.id)) continue;
    if (now - since < SPEECH_TO_SEAT_MS) wake(since + SPEECH_TO_SEAT_MS - now);
    else promote(person, (id) => !busy(id));
  }
  return { ...finish({ seats, speakingSince, lastSpoke, seatedAt }, byId, people), wakeInMs };
}

function finish(state: SeatingState, byId: ReadonlyMap<string, Participant>, people: readonly Participant[]): SeatingPlan {
  const seated = state.seats.flatMap((id) => byId.get(id) ?? []);
  return { state, seated, hidden: people.filter((person) => !state.seats.includes(person.id)) };
}

/** Lower sorts first: the speaker, raised hands oldest first, recent speakers, camera on, then join order. */
function priority(person: Participant, lastSpoke: ReadonlyMap<string, number>, order: ReadonlyMap<string, number>): readonly number[] {
  return [speaking(person) ? 0 : 1, person.isHandRaised ? (person.handRaiseOrder ?? 0) : Infinity, -(lastSpoke.get(person.id) ?? -Infinity), person.isVideoEnabled ? 0 : 1, order.get(person.id) ?? Infinity];
}

function compare(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < a.length; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0 && !Number.isNaN(difference)) return difference;
  }
  return 0;
}

/** The seat whose holder matters least, among those `allowed`; -1 when none may be replaced. */
function weakestSeat(seats: readonly string[], byId: ReadonlyMap<string, Participant>, rank: (person: Participant) => readonly number[], allowed: (id: string) => boolean): number {
  let weakest = -1;
  for (let index = 0; index < seats.length; index += 1) {
    const id = seats[index] ?? "";
    const person = byId.get(id);
    if (!person || !allowed(id)) continue;
    const current = byId.get(seats[weakest] ?? "");
    if (!current || compare(rank(person), rank(current)) > 0) weakest = index;
  }
  return weakest;
}
