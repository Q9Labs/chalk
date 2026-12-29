// @ts-check
/**
 * `sync_silent` (degraded): the Sync connection, which carries chat, raised hands and who is muted, stopped getting answers for
 * SILENT_MS or more, so the person read "Reconnecting". One finding per seat says how long, whether sound and video kept flowing on
 * their own connection, which way the traffic was lost, whether anyone else went silent at the same moment, and which network path
 * the socket was on (address family and Cloudflare location, never the address). It is a note when sound and video stopped too: then the
 * person's whole network was gone, and the findings about media say so.
 *
 * Two client events tell of a silence, `sync_heartbeat_gap` and a `sync_socket_close` with a long `heartbeat_gap_ms`. An older client
 * sends the first only after 40 s and never says how the silence ended; Sync's own closing span then says when the client gave up.
 * Every client since October 2026 pings twice a second, so a healthy socket closes with a gap under about a second.
 * A client row's time is when its upload arrived, which can be minutes late, so `clientClock` puts each event back where it happened.
 */
import { clock } from "./call.mjs";
import { cause, finding } from "./finding.mjs";
import { attr, number } from "./rows.mjs";
import { peopleOf } from "./seats.mjs";

/** The client shows "Reconnecting" from here (SYNC_HEALTH_BUDGET.recoveringAfterMs). */
const SILENT_MS = 4_000;
/** Sync's record of a socket the client gave up on follows the client's own within this. */
const CLOSE_MS = 30_000;
/** The client's clock, placed on the server's, may be off by an upload's delay. */
const CLOCK_MS = 2_000;
/** The share of a silence its call-stats windows must measure before they can say media never stopped. */
const COVERED = 0.8;
/** One call-stats window. */
const WINDOW_MS = 10_000;

/** @typedef {{ from: number, to: number, source: string, end: number, ended: "replaced" | "late" | null, row: any }} Silence `end` is the client's own clock; `ended` is null while no row says how it ended */

/**
 * When a client event happened. `elapsed_ms` counts from the start of the page load, and the page load's quickest upload shows when
 * that was, give or take that upload's own delay.
 * @param {any[]} rows @returns {(row: any) => number}
 */
function clientClock(rows) {
  const started = /** @type {Map<string, number>} */ (new Map());
  const page = (/** @type {any} */ row) => String(attr(row, "source_id") ?? "");
  for (const row of rows) {
    const elapsed = number(row, "elapsed_ms");
    if (elapsed !== undefined) started.set(page(row), Math.min(started.get(page(row)) ?? Infinity, row.time - elapsed));
  }
  return (row) => (started.get(page(row)) ?? Number.NaN) + (number(row, "elapsed_ms") ?? Number.NaN) || row.time;
}

/** The silences one client event tells of. @param {any} row @param {number} at when it happened @returns {Silence[]} */
function silenceOf(row, at) {
  const type = attr(row, "type");
  if (type !== "sync_heartbeat_gap" && type !== "sync_socket_close") return [];
  const outcome = attr(row, "outcome");
  const ms = type === "sync_heartbeat_gap" && outcome ? number(row, "duration_ms") : (number(row, "heartbeat_gap_ms") ?? (type === "sync_heartbeat_gap" ? number(row, "duration_ms") : undefined));
  if (ms === undefined || ms < SILENT_MS) return [];
  return [{ from: at - ms, to: at, source: String(attr(row, "source_id") ?? ""), end: number(row, "elapsed_ms") ?? Number.NaN, ended: outcome === "failed" || type === "sync_socket_close" ? "replaced" : outcome === "succeeded" ? "late" : null, row }];
}

/** Events of one silence overlap: an older client reports it at 40 s and at 60 s. @param {Silence[]} all */
function merged(all) {
  const kept = /** @type {Silence[]} */ ([]);
  for (const next of all.toSorted((a, b) => a.from - b.from || a.to - b.to)) {
    const last = kept.at(-1);
    if (last && next.source === last.source && next.from < last.to) kept[kept.length - 1] = { ...(next.to > last.to ? next : last), from: last.from, ended: last.ended === "replaced" ? last.ended : (next.ended ?? last.ended) };
    else kept.push(next);
  }
  return kept;
}

const SIDES = ["send_bitrate_kbps", "recv_bitrate_kbps"];

/**
 * Reads a window's bitrate. A gap, or a window without a side the seat's other windows measured, is unknown: NaN, which proves
 * neither. A gap because the browser was offline is zero.
 * @param {any[]} windows the seat's call-stats windows @returns {(row: any) => number}
 */
function bitrateOf(windows) {
  const sides = SIDES.filter((side) => windows.some((row) => number(row, side) !== undefined));
  return (row) => {
    if (attr(row, "gap")) return attr(row, "gap") === "offline" ? 0 : Number.NaN;
    return sides.length === 0 ? Number.NaN : sides.reduce((sum, side) => sum + (number(row, side) ?? Number.NaN), 0);
  };
}

/**
 * Whether sound and video kept flowing through a silence: true when every call-stats window it touches carried at least half the
 * seat's usual bitrate, false when one carried next to nothing, else null. A shorter silence than a window hides inside one, so it says nothing.
 * @param {any[]} rows @param {Silence} one
 */
function mediaFlowed(rows, one) {
  if (one.to - one.from < WINDOW_MS) return null;
  const windows = rows.filter((row) => attr(row, "type") === "call_stats");
  const bitrate = bitrateOf(windows);
  const measured = windows.map(bitrate).filter((rate) => !Number.isNaN(rate));
  const usual = measured.toSorted((a, b) => a - b)[Math.floor(measured.length / 2)] ?? 0;
  const inside = windows.filter((row) => {
    const end = number(row, "elapsed_ms") ?? Number.NaN;
    return String(attr(row, "source_id") ?? "") === one.source && end > one.end - (one.to - one.from) && end - (number(row, "window_ms") ?? 0) < one.end;
  });
  if (inside.length === 0 || usual === 0) return null;
  // Windows that never arrived leave the rest of the silence unmeasured, and the ones that did cannot speak for it.
  const covered = inside.reduce((sum, row) => sum + Math.min(number(row, "elapsed_ms") ?? 0, one.end) - Math.max((number(row, "elapsed_ms") ?? 0) - (number(row, "window_ms") ?? 0), one.end - (one.to - one.from)), 0);
  if (covered >= (one.to - one.from) * COVERED && inside.every((row) => bitrate(row) >= usual / 2)) return true;
  // The windows at the edges reach outside the silence, so stopped media shows in the emptiest one. Less than usual proves nothing.
  return inside.some((row) => bitrate(row) <= usual / 20) ? false : null;
}

/** The address family a socket came in on. An older Sync logs the address alone, so the family is read from it. @param {any} span */
export function familyOf(span) {
  const address = attr(span, "client_ip");
  const family = attr(span, "ip_family") ?? (address === undefined ? undefined : String(address).includes(":") ? "ipv6" : "ipv4");
  return family === undefined ? null : String(family);
}

const FAMILY = /** @type {Record<string, string>} */ ({ ipv6: "IPv6", ipv4: "IPv4" });
const seconds = (/** @type {number} */ ms) => `${Math.round(ms / 1000)} s`;
const overlap = (/** @type {Silence} */ a, /** @type {Silence} */ b) => a.from < b.to && b.from < a.to;

/**
 * One seat's silences, with what the rows say about each: when it ended, whether Sync still heard the person, whether sound and video
 * kept flowing, and the socket's network path.
 * @param {any[]} rows the seat's rows
 */
export function seatSilences(rows) {
  const spans = rows.filter((row) => String(row.event).startsWith("sync.websocket.") && attr(row, "protocol") !== "whiteboard-v1").sort((a, b) => a.time - b.time);
  const closes = spans.filter((row) => row.event === "sync.websocket.closed");
  const at = clientClock(rows);
  return merged(rows.flatMap((row) => silenceOf(row, at(row)))).map((one) => {
    // The socket that went silent was open before the silence began, which a socket that replaced it was not.
    const own = closes.find((row) => row.time > one.from && row.time - (number(row, "socket_age_ms") ?? 0) <= one.from + CLOCK_MS);
    const close = own && own.time < one.to + CLOSE_MS ? own : undefined;
    const to = close && attr(one.row, "outcome") === undefined ? Math.max(one.to, close.time) : one.to;
    const gap = close && number(close, "heartbeat_gap_ms");
    // An authenticated span does not say if it was the call socket or the whiteboard's, so the call socket's own close comes first.
    const socket = own ?? spans.findLast((row) => row.time <= one.from) ?? spans[0];
    return {
      ...one,
      to,
      ended: close && one.ended !== "late" ? "replaced" : one.ended,
      heard: gap === undefined || one.ended === "late" ? null : gap < Math.min(SILENT_MS, (to - one.from) / 2),
      flowed: mediaFlowed(rows, { ...one, to, end: one.end + to - one.to }),
      family: socket ? familyOf(socket) : null,
      edge: /** @type {string | undefined} */ (socket && attr(socket, "edge_location")),
      proof: close ? [one.row, close] : [one.row],
    };
  });
}

/** What the silences that say anything agree on, or null. @param {(boolean | null)[]} answers */
function agreed(answers) {
  const said = answers.filter((one) => one !== null);
  return said.every((one) => one === said[0]) ? (said[0] ?? null) : null;
}

/** Why it went silent, as far as the rows say, and on whose side. @param {{ shared: number, flowed: boolean | null, heard: boolean | null, path: string }} seen */
function why({ shared, flowed, heard, path }) {
  const on = path === "" ? "" : ` (${path})`;
  if (shared > 0) return cause(`${shared} other ${shared === 1 ? "person" : "people"} went silent at the same moment, so look at Sync and its tunnel first${on}`, "connecting", "unknown");
  if (flowed === false) return cause(`sound and video stopped too, so the person's whole network was gone or their device slept${on}`, "connecting", "client");
  if (heard) return cause(`Sync still heard this person, and nobody else went silent, so its answers were lost on the network path back to them, on this one connection${on}`, "connecting", "client");
  return cause(`nobody else went silent, so it was this one connection; the rows do not say which way the traffic was lost${on}`, "connecting", "unknown");
}

/** How the silences ended, as far as the rows say. @param {readonly Silence["ended"][]} ends */
function endedText(ends) {
  const count = (/** @type {Silence["ended"]} */ how) => ends.filter((one) => one === how).length;
  const said = [
    [count("replaced"), "the app replaced it"],
    [count("late"), "the answers came late"],
    [count(null), "the rows do not say how it ended"],
  ].filter(([times]) => times !== 0);
  return said.map(([times, text]) => (ends.length === 1 ? text : `${text} ${times === ends.length ? "each time" : times === 1 ? "once" : `${times} times`}`)).join(", ");
}

const named = (/** @type {(string | null | undefined)[]} */ values) => [...new Set(values.filter((value) => typeof value === "string"))].join(" and ");

/**
 * Every seat whose Sync connection went silent. One person's other seats, on a second device or in a second tab, are not someone else.
 * @param {{ rows: readonly any[] }} call @param {import("./seats.mjs").Seat[]} everySeat
 */
export function silenceFindings(call, everySeat) {
  const personOf = new Map(peopleOf(everySeat).flatMap((person) => person.map((seat) => [seat.hash, person[0].hash])));
  const who = (/** @type {string} */ hash) => personOf.get(hash) ?? hash;
  const seats = [...Map.groupBy(call.rows, (row) => row.participant)].flatMap(([participant, rows]) => (participant ? [{ participant, silences: seatSilences(rows) }] : [])).filter((seat) => seat.silences.length > 0);
  return seats.map(({ participant, silences }) => {
    const shared = new Set(seats.filter((other) => who(other.participant) !== who(participant) && other.silences.some((theirs) => silences.some((ours) => overlap(ours, theirs)))).map((other) => who(other.participant))).size;
    const lasted = silences.map((one) => one.to - one.from);
    const longest = silences[lasted.indexOf(Math.max(...lasted))];
    const flowed = agreed(silences.map((one) => one.flowed));
    const total = lasted.reduce((sum, ms) => sum + ms, 0);
    const many = silences.length === 1 ? `for ${seconds(total)}` : `${silences.length} times for ${seconds(total)} in all, the longest ${seconds(longest.to - longest.from)} at ${clock(longest.from)} UTC`;
    const edges = named(silences.map((one) => one.edge));
    const path = [named(silences.map((one) => one.family && (FAMILY[one.family] ?? one.family))), edges && `Cloudflare ${edges}`].filter(Boolean).join(", ");
    return finding(
      "sync_silent",
      participant,
      silences[0].from,
      Math.max(...silences.map((one) => one.to)),
      `got no answers on the connection for chat, hands and mute ${many}${flowed ? ", while sound and video kept flowing" : ""}; ${endedText(silences.map((one) => one.ended))}`,
      why({ shared, flowed, heard: agreed(silences.map((one) => one.heard)), path }),
      silences.flatMap((one) => one.proof),
      shared === 0 && flowed === false,
    );
  });
}
