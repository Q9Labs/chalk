// @ts-check
/**
 * The Episode's seats from its Postgres rows, and the people they belong to. One person can hold several seats: a reload, a second
 * device or a rejoin each makes a new seat, so the rules that ask "did this person ever get in" read a person, not a seat.
 */
import { attr, participantHash } from "./rows.mjs";

/**
 * @typedef {{ participant: string, hash: string, name: string | null, role: string | null, metadata: Record<string, unknown> | null,
 *   identity: string | null, identity_kind: string | null, account: string | null, created_at: string, joined_at: string | null,
 *   left_at: string | null, left_reason: string | null }} Seat
 */

const text = (/** @type {any} */ row, /** @type {string} */ name) => {
  const value = attr(row, name);
  return value === undefined || value === null ? null : String(value);
};

/** The metadata the Tenant gave a seat: a JSON object, which a flattened row holds as one dotted field per key. @param {any} row */
function metadataOf(row) {
  const entries = Object.entries(row.attrs).flatMap(([key, value]) => (key.startsWith("metadata.") && value !== null ? [[key.slice("metadata.".length), value]] : []));
  return entries.length > 0 ? Object.fromEntries(entries) : null;
}

/** Every seat of the Episode, in the order they were made. @param {readonly any[]} rows the Episode's normalized rows */
export function seatsOf(rows) {
  return rows
    .filter((row) => row.event === "db.participant" && attr(row, "participant_id"))
    .map((row) => {
      const participant = String(attr(row, "participant_id"));
      const created = text(row, "created_at") ?? text(row, "joined_at") ?? new Date(row.time).toISOString();
      /** @type {Seat} */
      const seat = {
        participant,
        hash: participantHash(participant),
        name: text(row, "name"),
        role: text(row, "role"),
        metadata: metadataOf(row),
        identity: text(row, "identity_id"),
        identity_kind: text(row, "identity_kind"),
        account: text(row, "account_id"),
        created_at: created,
        joined_at: text(row, "first_joined_at") ?? text(row, "joined_at"),
        left_at: text(row, "left_at"),
        left_reason: text(row, "last_left_reason"),
      };
      return seat;
    })
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.participant.localeCompare(b.participant));
}

/**
 * One person across their seats: the identity or account, else the name with the metadata the Tenant gave the seat (Tuition
 * Highway puts its own principal key there). A guest with neither, like a public-link guest, is only their seat: two such guests can
 * share a name.
 * @param {Seat} seat
 */
export const personKey = (seat) => seat.identity ?? seat.account ?? (seat.metadata && Object.keys(seat.metadata).length > 0 ? `${seat.name}|${JSON.stringify(seat.metadata)}` : `seat:${seat.participant}`);

/** Each person's seats, in seat order. @param {readonly Seat[]} seats @returns {Seat[][]} */
export const peopleOf = (seats) => [...Map.groupBy(seats, personKey).values()];

/** The person's display name, quoted, as findings name them. @param {readonly Seat[]} seats */
export const nameOf = (seats) => `"${seats[0].name ?? "unnamed"}"`;

/**
 * The role a Tenant gave a person: `role` in the seat's metadata, else the kind in a metadata value shaped `<kind>:<id>` (Tuition
 * Highway's principal keys are `teacher:…`, `student:…`, `user:…`), with Chalk's own role after it.
 * @param {Seat} seat
 */
export function roleOf(seat) {
  const metadata = seat.metadata ?? {};
  const kind = typeof metadata.role === "string" ? metadata.role : Object.values(metadata).flatMap((value) => (typeof value === "string" ? (/^([a-z_]+):\S+$/iu.exec(value)?.[1] ?? []) : []))[0];
  return [kind, seat.role].filter(Boolean).join("/") || "unknown";
}

// oxlint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu;

/**
 * Text a guest or a Tenant typed with every control character (a newline, an ANSI escape, a C1 code) as a visible `\u` escape, so a
 * name can't add a line, fake a finding or move the terminal's cursor.
 * @param {string} text
 */
export const visible = (text) => text.replace(CONTROL, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);

/**
 * A seat as a report names it: `Participant 1a2b3c4d "Name"`, the short hash for exact cross-reference and the display name its
 * Postgres row holds, or the hash alone when the seat has no name.
 * @param {string | undefined} hash @param {readonly Seat[]} seats
 */
export function seatLabel(hash, seats) {
  const name = seats.find((seat) => seat.hash === hash)?.name;
  return `Participant ${(hash ?? "unknown").slice(0, 8)}${name ? ` ${JSON.stringify(visible(name)).replaceAll("\\\\u", "\\u")}` : ""}`;
}
