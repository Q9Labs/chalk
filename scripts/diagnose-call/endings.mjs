/**
 * How a seat that vanished ended, and whether its person got back in. The node closes a session `dropped` and the database expires a
 * presence whether the network failed or the person closed the page, so neither row says which it was. Three other rows do:
 * - the client's last word, its `client.call_ended` record: `page_closed` or `left` is the person going;
 * - why Sync's socket closed: `client_closed` or `transport_error` is the device ending the socket over a network that still worked, as
 *   it does when a tab or an app is ended. `timeout` or `delivery_failure` is a network that went away;
 * - whether the page was out of sight by then.
 *
 * A person who closed the page lost nothing, and neither did one whose page ended while out of sight and who never came back, so the
 * finding is a note. A word that comes after the media was lost proves nothing: people close a call that has died. A session that never
 * connected is a note too when its seat was never opened (`neverOpened`).
 */
import { cause } from "./finding.mjs";
import { attr, number } from "./rows.mjs";
import { personKey } from "./seats.mjs";

const PERSON_WENT = { page_closed: "closed the page", left: "left" };
const DEVICE_CLOSED = new Set(["client_closed", "transport_error"]);
const AWAY = new Set(["hidden", "background"]);
const SIGHT = new Set([...AWAY, "visible", "foreground"]);
/** Sync renews a presence at every other 20 s ping, so a client is last seen up to this long before it is gone. */
const RENEWED_MS = 40_000;

const isClient = (row) => row.source !== "sync" && attr(row, "source_id") !== undefined;
const clientState = (row) => (attr(row, "type") === "state_changed" ? attr(row, "state") : undefined);
const isBack = (row) => (row.event === "sfu.ice.state" && attr(row, "state") === "connected") || (row.event === "sdk.telemetry" && clientState(row) === "live");

/** The other seats of the person who holds this one. */
function otherSeats(seats, participant) {
  const own = seats.find((seat) => seat.hash === participant);
  return new Set(own ? seats.filter((seat) => seat !== own && personKey(seat) === personKey(own)).map((seat) => seat.hash) : []);
}

/**
 * Whether the person a finding names got back in: a client of theirs went live, or the node saw a session of theirs connect. Their own
 * seat counts after the finding's end. Another seat of theirs counts from when the trouble began (`since`), because the node takes up
 * to a minute and the database two to close a dead seat, and a person who opens the page again is back before that.
 */
export function recoveredAfter(call, seats, { participant, to, since = to }) {
  const others = otherSeats(seats, participant);
  return call.rows.some((row) => isBack(row) && ((row.participant === participant && row.time > to) || (others.has(row.participant) && row.time > since)));
}

/** When the node last lost a connection's media: the first of its peer states since it was last connected. */
function lostAt(call, connection, until) {
  let lost;
  for (const row of call.nodeEvents(connection)) {
    if (row.event !== "sfu.peer.state" || row.time > until) continue;
    lost = attr(row, "state") === "connected" ? undefined : (lost ?? row.time);
  }
  return lost;
}

/** The client's rows of a seat, each with when it happened, in that order. */
const clientRows = (call, participant) =>
  call.rows
    .filter((row) => row.participant === participant && isClient(row))
    .map((row) => ({ row, at: call.happenedAt(row) }))
    .sort((a, b) => a.at - b.at);

/** The person went, by the client's last word: said before the media stopped, by the page that held the call, with no recovery under way. */
function saidSo(client, lost) {
  const word = client.findLast(({ row }) => row.event === "client.call_ended");
  const did = word && PERSON_WENT[attr(word.row, "end_reason")];
  if (!did || word.at > lost || attr(client.at(-1).row, "source_id") !== attr(word.row, "source_id")) return undefined;
  const state = client.findLast(({ row, at }) => at <= word.at && clientState(row));
  if (state && clientState(state.row) === "reconnecting") return undefined;
  return { did, text: `the client's last word was ${attr(word.row, "end_reason")}, before its media stopped`, row: word.row };
}

/**
 * The page ended out of sight: the device closed its Sync socket before the media stopped, the client saw nothing fail, and the person
 * did not look at the page again. One who does look again, and finds the call gone, lost it.
 */
function endedUnseen(call, participant, client, lost) {
  const sync = call.rows.filter((row) => row.participant === participant && ["sync.socket.live", "sync.socket.closed"].includes(row.event)).at(-1);
  if (sync?.event !== "sync.socket.closed" || !DEVICE_CLOSED.has(attr(sync, "sync_close_reason")) || sync.time > lost) return undefined;
  const page = client.findLast(({ row }) => SIGHT.has(attr(row, "platform_state")));
  if (!page || page.at > sync.time || !AWAY.has(attr(page.row, "platform_state"))) return undefined;
  const state = client.findLast(({ row }) => clientState(row));
  const word = client.findLast(({ row, at }) => at >= page.at && row.event === "client.call_ended");
  if (["reconnecting", "failed"].includes(state && clientState(state.row)) || (word && !(attr(word.row, "end_reason") in PERSON_WENT))) return undefined;
  return { did: "ended the page while it was out of sight and never came back", text: `the page was ${attr(page.row, "platform_state")} when the device closed its Sync socket (${attr(sync, "sync_close_reason")}), before its media stopped`, row: sync };
}

/** When the trouble a `dropped` or `connection_expired` finding tells of began, and by when the client was gone at the latest. */
function vanished(call, found) {
  if (found.kind === "dropped") {
    const end = call.ends.find((one) => one.participant === found.participant && one.row.time === found.to);
    const lost = (end && lostAt(call, end.connection, found.to)) ?? found.to;
    return { since: lost, lost };
  }
  const session = call.rows.findLast((row) => row.event === "sfu.session.registered" && row.participant === found.participant && row.time <= found.from);
  return { since: found.since, lost: (session && lostAt(call, session.connection, found.from)) ?? found.since + RENEWED_MS };
}

/**
 * Why a session that never connected cost nobody anything, when its seat was made and no browser ever opened it: the seat never joined, its
 * client sent nothing and the node saw no peer. Its person either got in on another seat, or never arrived at all, which `never_arrived` says.
 */
function neverOpened(call, seats, found, one) {
  const seat = seats.find((candidate) => candidate.hash === one.participant);
  const seen = (row) => isClient(row) || (row.event === "sfu.peer.state" && attr(row, "state") !== "closed");
  if (!seat || seat.joined_at || call.rows.some((row) => row.participant === one.participant && seen(row))) return undefined;
  if (recoveredAfter(call, seats, { ...one, since: one.from })) return "no browser ever opened this seat, and its person got in on another one";
  const own = new Set([one.participant, ...otherSeats(seats, one.participant)]);
  return found.some((other) => other.kind === "never_arrived" && own.has(other.participant)) ? "no browser ever opened this seat: its person never arrived" : undefined;
}

/** A finding of something its person did not lose: a note, with the row that says so when there is one. */
function harmless(one, why, row) {
  return { ...one, benign: true, cause: why.text, stage: why.stage, side: why.side, notes: why.notes, proof: row ? { ids: [row.id, ...one.proof.ids].slice(0, 4), total: one.proof.total + 1 } : one.proof };
}

/** The ways a seat ended among `found`: each a note when its person lost nothing, else with when the trouble began. */
export function withEndings(call, seats, found) {
  return found.map((one) => {
    if (one.kind === "never_connected") {
      const spare = neverOpened(call, seats, found, one);
      return spare ? harmless(one, cause(spare, "joining", "client")) : { ...one, since: one.from };
    }
    if (one.kind !== "dropped" && one.kind !== "connection_expired") return one;
    const { since, lost } = vanished(call, one);
    const client = clientRows(call, one.participant);
    const unseen = () => (recoveredAfter(call, seats, { ...one, since }) ? undefined : endedUnseen(call, one.participant, client, lost));
    const gone = saidSo(client, lost) ?? unseen();
    if (!gone) return { ...one, since };
    return harmless({ ...one, since, experience: `${gone.did}; ${one.experience}` }, cause(`${gone.text}, so the person went and no connection failed`, "leaving", "client"), gone.row);
  });
}
