/**
 * How a seat that vanished ended, and whether its person got back in. The node closes a session `dropped` and the database expires a
 * presence whether the network failed or the person closed the page, so neither row says which it was. Three other rows do:
 * - the client's last word, its `client.call_ended` record: `page_closed` or `left` is the person going;
 * - why Sync's socket closed, and what went on around it (`ENDS_WITHIN_MS`): a tab or an app that is ended, or a device that goes to sleep,
 *   pings to the last and takes its media with it. `timeout` or `delivery_failure` is a network that went away;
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
/**
 * How long after its Sync socket closed the node calls the media of a page that ended lost, by why the socket closed. The node says so 5 s
 * after the last packet and looks every 2 s. `client_closed` is the client's own goodbye, and a phone lets an app in the background run on
 * for some seconds after it. `transport_error` is a socket cut without one, and a failing network does that too. But a page that is still up
 * goes on sending, or its pings had stopped before. In a week of production calls the 11 sockets of browsers that were killed all had a ping
 * in their last second and media lost within 6 s. Of 93 sockets that were cut under a client that came back, two did, and both devices had
 * frozen the page.
 */
const ENDS_WITHIN_MS = { client_closed: 15_000, transport_error: 7500 };
/** A client that is up pings Sync about once a second, so after a longer gap it was gone, or out of reach, before the socket closed. */
const PINGED_MS = 2000;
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
  return { did, text: `the client's last word was ${attr(word.row, "end_reason")}, before its media stopped, so the person went and no connection failed`, row: word.row };
}

/** Whether a socket closed because its page ended, by its last ping and by when the node lost the page's media. */
function endedWith(closed, lost) {
  const after = lost - closed.time;
  return number(closed, "heartbeat_gap_ms") <= PINGED_MS && after >= 0 && after <= (ENDS_WITHIN_MS[attr(closed, "sync_close_reason")] ?? -1);
}

/**
 * The page ended out of sight: its Sync socket and its media stopped together, the client saw nothing fail, and the person did not look at
 * the page again. One who does look again, and finds the call gone, lost it.
 */
function endedUnseen(call, participant, client, lost) {
  const sync = call.rows.filter((row) => row.participant === participant && ["sync.socket.live", "sync.socket.closed"].includes(row.event)).at(-1);
  if (sync?.event !== "sync.socket.closed" || !endedWith(sync, lost)) return undefined;
  const page = client.findLast(({ row }) => SIGHT.has(attr(row, "platform_state")));
  if (!page || page.at > sync.time || !AWAY.has(attr(page.row, "platform_state"))) return undefined;
  const state = client.findLast(({ row }) => clientState(row));
  const word = client.findLast(({ row, at }) => at >= page.at && row.event === "client.call_ended");
  if (["reconnecting", "failed"].includes(state && clientState(state.row)) || (word && !(attr(word.row, "end_reason") in PERSON_WENT))) return undefined;
  return {
    did: "was away when the page ended and never came back",
    text: `the page was ${attr(page.row, "platform_state")}, and it pinged Sync until its socket closed (${attr(sync, "sync_close_reason")}) and its media stopped with it, so the device ended the page and no connection failed`,
    row: sync,
  };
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
    return harmless({ ...one, since, experience: `${gone.did}; ${one.experience}` }, cause(gone.text, "leaving", "client"), gone.row);
  });
}
