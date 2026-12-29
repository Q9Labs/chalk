// @ts-check
/**
 * Whether a blocked microphone kept someone, or the whole call, from being heard:
 * - `mic_blocked` (note): the browser or the device refused a person the microphone, and none of their seats ever sent one. It is a
 *   note because a listener or an observer who never wants to speak looks the same.
 * - `nobody_heard` (degraded): two people were in the call together for TOGETHER_MS or more, nobody ever sent a microphone, camera or
 *   screen, and at least one of them had the microphone blocked. The call never happened, and the block is the likely reason.
 *
 * Both rest on something that is not there, so they are judged only when the rows cover the person's (or the call's) whole time and
 * the node logged their media sessions (recordings.mjs `nodeLogged`).
 */
import { cause, finding } from "./finding.mjs";
import { nodeLogged, provedQuiet } from "./recordings.mjs";
import { attr } from "./rows.mjs";
import { nameOf, peopleOf } from "./seats.mjs";

/** @typedef {import("./seats.mjs").Seat} Seat */
/** @typedef {import("./seat-telemetry.mjs").SeatTelemetry} SeatTelemetry */

/** Two people together for less than this may just have missed each other. */
const TOGETHER_MS = 60_000;

/** When a seat was in the call; an open one lasts until `end`. @param {Seat} seat @param {number} end */
const stay = (seat, end) => ({ from: Date.parse(seat.joined_at ?? ""), to: seat.left_at ? Date.parse(seat.left_at) : end });

/**
 * The longest stretch two different people shared, or null when it was shorter than TOGETHER_MS.
 * @param {Seat[][]} people @param {number} end
 */
function together(people, end) {
  const shared = people.flatMap((person, index) =>
    people.slice(index + 1).flatMap((other) =>
      person.flatMap((one) =>
        other.map((two) => {
          const [a, b] = [stay(one, end), stay(two, end)];
          return { from: Math.max(a.from, b.from), to: Math.min(a.to, b.to) };
        }),
      ),
    ),
  );
  const longest = shared.filter(({ from, to }) => to - from >= TOGETHER_MS).toSorted((a, b) => b.to - b.from - (a.to - a.from))[0];
  return longest ?? null;
}

/**
 * @param {any} call
 * @param {readonly Seat[]} seats
 * @param {readonly SeatTelemetry[]} telemetry
 * @param {{ covers: (made: number) => boolean, end: number }} options `end`: when the Episode ended, or now
 */
export function quietFindings(call, seats, telemetry, { covers, end }) {
  const denied = new Set(telemetry.filter((row) => row.mic_denied > 0).map((row) => row.participant));
  const spoke = new Set(call.rows.filter((/** @type {any} */ row) => row.event === "sfu.publication.started" && attr(row, "source") === "microphone").map((/** @type {any} */ row) => row.participant));
  const people = peopleOf(seats);
  const neverSpoke = (/** @type {Seat[]} */ person) => {
    const hashes = new Set(person.map((seat) => seat.hash));
    return covers(Date.parse(person[0].created_at)) && nodeLogged(call, (participant) => hashes.has(participant)) && !person.some((seat) => spoke.has(seat.hash));
  };
  const blocked = people.filter((person) => person.some((seat) => seat.joined_at !== null && denied.has(seat.hash)) && neverSpoke(person));
  const proof = (/** @type {Seat[][]} */ who) => {
    const hashes = new Set(who.flat().map((seat) => seat.hash));
    return call.rows.filter((/** @type {any} */ row) => hashes.has(row.participant));
  };
  const notes = blocked.map((person) => {
    const seat = person.find((one) => denied.has(one.hash)) ?? person[0];
    const text = "could not be heard: the browser or the device blocks the microphone, and no microphone was sent from any of their seats; they have to allow it and reload";
    return { ...finding("mic_blocked", seat.hash, Date.parse(seat.joined_at ?? seat.created_at), end, text, cause(text, "publishing", "client"), proof([person])), who: nameOf(person) };
  });
  const shared = blocked.length > 0 && provedQuiet(call) && covers(Date.parse(seats[0].created_at)) ? together(people, end) : null;
  if (shared === null) return notes;
  const text = `was silent: people were together for ${Math.round((shared.to - shared.from) / 60_000)} min and no one ever sent a microphone, camera or screen; the microphone was blocked for ${blocked.map(nameOf).join(", ")}`;
  return [...notes, finding("nobody_heard", undefined, shared.from, shared.to, text, cause(text, "publishing", "client"), proof(blocked))];
}
