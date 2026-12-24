// @ts-check
/**
 * Three ways a person never got into a call, from the seats Postgres holds and the telemetry each seat's browser sent:
 * - `never_arrived` (degraded): the Tenant's server made the person a seat, and no browser ever sent telemetry for any of their
 *   seats, so the link was never opened or the page died before the SDK loaded. It is judged only when the window's telemetry covers
 *   the person's whole time in the Episode, from their first seat until the Episode ended (with ARRIVAL_GRACE_MS for late uploads)
 *   or now: a browser may have sent telemetry before the window or after it, and silence the sweep did not read proves nothing.
 * - `mic_denied_loop` (broken): two or more consecutive seats of the person each reported the microphone permission denied, gave up
 *   quickly (never joined, or left within LOOP_SEAT_MS), and were replaced by the next seat within LOOP_SEAT_MS of their end. A working
 *   seat between two denials, or a long gap before the person came back, splits them into separate denials, not one loop. Rejoining cannot fix a blocked permission, so each new seat fails the same
 *   way until the person allows the microphone. A seat that stays in the call with the microphone denied (a listener, a host's
 *   observer account) is not a loop.
 * - `sync_join_loop` (broken): two or more consecutive seats of the person each failed to open Sync while joining (a failed Sync
 *   connect or a Sync dial timeout, and the client never went live), over at least LOCKOUT_MS from the first seat's creation to the
 *   last one's end. A later seat that gets in does not soften it: the person was locked out for that long, so the finding is not one
 *   the engine lowers for a recovery. A single failed seat that the next one fixes is only its `failed_join`. Every run of failed seats
 *   is measured, and the one with the most seats that lasted LOCKOUT_MS is told, so a quick run never hides a later lockout. A run
 *   holds one visit: a failed seat made more than RETRY_MS after the one before it ended starts a new run, so a person who left and
 *   tried again much later is not counted as locked out in between.
 *   The finding cross-checks Sync's own records. Sync's traces (`diagnose call` reads them) log every socket whose token named a seat,
 *   so none for any failed seat, while other seats reached Sync around then, says the upgrades stalled before they reached Sync. The
 *   relayed socket facts (all the sweep reads) are written only once a socket was admitted and recovered, so a socket Sync rejected
 *   before that leaves none: with facts alone, their absence leaves the question open.
 */
import { participantHash } from "../rows.mjs";

/** @typedef {import("../seats.mjs").Seat} SweepSeat */
/** @typedef {import("../seat-telemetry.mjs").SeatTelemetry} SweepSeatTelemetry */
/** @typedef {{ level: string, code: string, who: string, at_ms: number, detail: string }} SweepFinding a finding as the person rules make it (signals.mjs turns it into the engine's) */
/** @typedef {(level: SweepFinding["level"], code: string, who: string, at_ms: number, detail: string) => SweepFinding} MakeFinding */
/**
 * Sync's socket records by Participant hash (signals.mjs syncSockets): `reached` is when Sync authenticated a socket's token (it
 * reached Sync, and admission or recovery could still fail), `live` when Sync's seat went live, `closes` how Sync closed it. `read`
 * says the Episode's rows held any Sync record; `traced` that they held Sync's traces, which log sockets before admission too.
 * @typedef {{ read: boolean, traced: boolean, sockets: Map<string, { reached: number[], live: number[], closes: { time: number, reason: string, phase: string }[] }> }} SyncSockets
 */

/** A seat this young may still be loading, so its silence says nothing yet. */
const ARRIVAL_GRACE_MS = 120_000;
/** A seat that ended this soon after it was made gave up rather than stayed, and a seat made this soon after the last one ended replaced it. */
const LOOP_SEAT_MS = 300_000;
/** Failed Sync joins in a row that kept the person out this long are a lockout, not a blip. */
const LOCKOUT_MS = 60_000;
/** A failed seat made this long after the one before it ended is a separate visit, so the time between is not a lockout. */
const RETRY_MS = 120_000;
/** Another seat going live in Sync this close to the lockout counts as Sync being up then. */
const AROUND_MS = 300_000;

/**
 * @param {readonly SweepSeat[]} seats one person's seats in one Episode, in seat order
 * @param {readonly SweepSeatTelemetry[]} telemetry the Episode's telemetry, one row per seat that sent any
 * @param {MakeFinding} finding
 * @param {(made: number) => boolean} covers whether the sweep read every telemetry row from `made` to the end of the Episode
 * @param {SyncSockets} [sync] Sync's socket records of the Episode
 * @returns {SweepFinding[]}
 */
export function arrivalFindings(seats, telemetry, finding, covers, sync = { read: false, traced: false, sockets: new Map() }) {
  const who = `"${seats[0].name ?? "unnamed"}"`;
  const rows = seats.flatMap((seat) => telemetry.filter((row) => row.participant === participantHash(seat.participant)));
  const arrival = arrivalFinding(seats, rows, finding, who, covers);
  return arrival.length > 0 ? arrival : [...loopFinding(seats, rows, finding, who), ...syncLoopFinding(seats, telemetry, finding, who, sync)];
}

/** @param {readonly SweepSeat[]} seats @param {readonly SweepSeatTelemetry[]} rows @param {MakeFinding} finding @param {string} who @param {(made: number) => boolean} covers */
function arrivalFinding(seats, rows, finding, who, covers) {
  const made = Date.parse(seats[0].created_at);
  if (!neverArrived(seats, rows) || !covers(made)) return [];
  return [finding("degraded", "never_arrived", who, made, `the Tenant's server made ${count(seats.length)}, and no browser ever sent telemetry for any: the link was never opened, or the page failed before the SDK loaded`)];
}

/** @param {readonly SweepSeat[]} seats @param {readonly SweepSeatTelemetry[]} rows @param {MakeFinding} finding @param {string} who */
function loopFinding(seats, rows, finding, who) {
  const denied = new Set(rows.filter((row) => Number(row.mic_denied) > 0).map((row) => row.participant));
  const looped = longestRun(seats, (seat, next) => denied.has(participantHash(seat.participant)) && gaveUp(seat) && replaced(seat, next));
  if (looped.length < 2) return [];
  return [finding("broken", "mic_denied_loop", who, Date.parse(looped[0].created_at), `${looped.length} seats in a row reported the microphone permission denied and were replaced within ${LOOP_SEAT_MS / 60_000} min; rejoining cannot fix it until they allow the microphone in the browser`)];
}

/**
 * @param {readonly SweepSeat[]} seats @param {readonly SweepSeatTelemetry[]} telemetry the Episode's telemetry @param {MakeFinding} finding
 * @param {string} who @param {SyncSockets} sync
 */
function syncLoopFinding(seats, telemetry, finding, who, sync) {
  const byHash = new Map(telemetry.map((row) => [row.participant, row]));
  const rowOf = (/** @type {SweepSeat} */ seat) => byHash.get(participantHash(seat.participant));
  const retried = (/** @type {SweepSeat} */ seat, /** @type {SweepSeat} */ next) => Date.parse(next.created_at) - endOf(seat, rowOf(seat)) <= RETRY_MS;
  const runs = streaks(seats, (seat) => syncFailed(rowOf(seat)), retried).map((run) => ({ run, from: Date.parse(run[0].created_at), to: Math.max(...run.map((seat) => endOf(seat, rowOf(seat)))) }));
  const lockouts = runs.filter((one) => one.run.length >= 2 && one.to - one.from >= LOCKOUT_MS);
  const worst = lockouts.toSorted((a, b) => b.run.length - a.run.length || b.to - b.from - (a.to - a.from))[0];
  if (!worst) return [];
  const { run, from, to } = worst;
  const failed = run.flatMap((seat) => rowOf(seat) ?? []);
  const sum = (/** @type {"connect_failed" | "dial_timeouts"} */ what) => failed.reduce((total, row) => total + Number(row[what] ?? 0), 0);
  const closes = tally(failed.flatMap((row) => row.join_closes ?? []));
  const trouble = [...(sum("dial_timeouts") > 0 ? [plural(sum("dial_timeouts"), "Sync dial timeout")] : []), ...(sum("connect_failed") > 0 ? [`${plural(sum("connect_failed"), "failed Sync connect")}${closes ? ` (close ${closes})` : ""}`] : [])];
  const later = seats.slice(seats.indexOf(run.at(-1) ?? run[0]) + 1).find((seat) => rowOf(seat)?.live_at || seat.joined_at);
  const gotIn = later ? `; a later seat got in by ${clock(rowOf(later)?.live_at ?? later.joined_at)}, but only after that lockout` : "";
  const hashes = new Set(run.map((seat) => participantHash(seat.participant)));
  return [finding("broken", "sync_join_loop", who, from, `${run.length} seats in a row could not open Sync while joining, over ${span(to - from)} (${trouble.join(", ")}), so the person was locked out of the call${gotIn}; ${syncCrossCheck(sync, hashes, from, to)}`)];
}

/**
 * What Sync's own records say about failed seats: which reached Sync and how it closed them, or, only when Sync's traces were read,
 * that none reached it, with the other seats that went live (or at least reached Sync) around then as evidence that Sync was taking
 * sockets. Facts alone never prove a socket missed Sync, since Sync writes them only after admission and recovery.
 * @param {SyncSockets} sync @param {Set<string>} failed the failed seats' hashes @param {number} from @param {number} to
 */
function syncCrossCheck(sync, failed, from, to) {
  if (!sync.read) return "Sync's socket records did not reach this read, so whether these upgrades reached Sync is unknown";
  const n = failed.size;
  const seen = [...failed].flatMap((hash) => sync.sockets.get(hash) ?? []);
  const near = (/** @type {number[]} */ times) => times.some((time) => time >= from - AROUND_MS && time <= to + AROUND_MS);
  const others = [...sync.sockets].filter(([hash]) => !failed.has(hash)).map(([, one]) => one);
  const live = others.filter((one) => near(one.live)).length;
  const reached = others.filter((one) => !near(one.live) && near(one.reached)).length;
  const around = [...(live > 0 ? [`${plural(live, "other seat")} of the Episode went live in Sync`] : []), ...(reached > 0 ? [`${plural(reached, live > 0 ? "more" : "other seat")}${live > 0 ? "" : " of the Episode"} reached Sync`] : [])].join(" and ");
  const these = n === 1 ? "this seat" : `any of these ${n} seats`;
  if (seen.length === 0) {
    if (!sync.traced) return `Sync's relayed socket records hold nothing for ${these}, but Sync writes them only after it admits a socket, so a socket it rejected earlier leaves none and whether these upgrades reached Sync is unknown here; diagnose call reads Sync's traces and can tell`;
    return around
      ? `Sync's traces hold no socket for ${these} while ${around} around then, so Sync was taking sockets and these upgrades stalled before they reached it (the browser's network, a proxy or a firewall)`
      : `Sync's traces hold no socket for ${these}, and no other seat reached Sync around then either, so a Sync outage is not ruled out`;
  }
  const lives = seen.reduce((total, one) => total + one.live.length, 0);
  const auths = seen.reduce((total, one) => total + one.reached.length, 0);
  const closed = tally(seen.flatMap((one) => one.closes.map((close) => `${close.reason} in ${close.phase}`)));
  const said = [...(lives > 0 ? [`went live ${plural(lives, "time")}`] : auths > 0 ? [`authenticated ${plural(auths, "time")}`] : []), ...(closed ? [`closed ${closed}`] : [])].join(", ");
  const rest = seen.length < n ? `; ${sync.traced ? "it logged no socket for" : "its relayed records hold nothing for"} the other ${n - seen.length}` : "";
  return `Sync logged ${seen.length} of these ${n} seats (${said || "no live or close"}), so those upgrades reached Sync${rest}${around ? `, while ${around} around then` : ""}`;
}

/** A seat whose client failed to open Sync while joining and never went live. @param {SweepSeatTelemetry | undefined} row */
const syncFailed = (row) => row !== undefined && (Number(row.connect_failed) > 0 || Number(row.dial_timeouts) > 0) && !row.live_at;

/** When a seat ended: its leave, else the last telemetry it sent, else its creation. @param {SweepSeat} seat @param {SweepSeatTelemetry | undefined} row */
const endOf = (seat, row) => Math.max(...[seat.left_at, row?.last, seat.created_at].map((time) => Date.parse(time ?? "")).filter(Number.isFinite));

/**
 * Every stretch of consecutive seats that each pass and each follow the one before closely enough, in seat order.
 * @param {readonly SweepSeat[]} seats @param {(seat: SweepSeat) => boolean} test @param {(seat: SweepSeat, next: SweepSeat) => boolean} linked
 */
function streaks(seats, test, linked) {
  /** @type {SweepSeat[][]} */ const runs = [];
  /** @type {SweepSeat[]} */ let run = [];
  for (const seat of seats) {
    if (run.length > 0 && (!test(seat) || !linked(run[run.length - 1], seat))) (runs.push(run), (run = []));
    if (test(seat)) run.push(seat);
  }
  return run.length > 0 ? [...runs, run] : runs;
}

/** Each value with its count, `1006 x3, 1011 x1`. @param {string[]} values */
const tally = (values) => [...Map.groupBy(values, (value) => value)].map(([value, all]) => `${value} x${all.length}`).join(", ");
/** @param {number} n @param {string} what */
const plural = (n, what) => `${n} ${what}${n === 1 ? "" : "s"}`;
/** @param {number} ms */
const span = (ms) => (ms >= 60_000 ? `${(ms / 60_000).toFixed(1)} min` : `${Math.round(ms / 1000)} s`);
/** @param {string | null | undefined} time */
const clock = (time) => (time && Number.isFinite(Date.parse(time)) ? `${new Date(time).toISOString().slice(11, 19)}Z` : "?");

/** @param {readonly SweepSeat[]} seats @param {readonly SweepSeatTelemetry[]} rows */
const neverArrived = (seats, rows) => rows.length === 0 && seats.every((seat) => seat.joined_at === null);

/** When an Episode's rows are all in: its end plus ARRIVAL_GRACE_MS, or now when that is sooner or it is still open. @param {string | null | undefined} ended_at @param {number} now */
export const evidenceEnd = (ended_at, now) => (ended_at ? Math.min(now, Date.parse(ended_at) + ARRIVAL_GRACE_MS) : now);

/**
 * A covers check for arrivalFindings: the window starts at or before the first seat and reaches the Episode's end plus
 * ARRIVAL_GRACE_MS, or now for an Episode still open (whose first seat must be ARRIVAL_GRACE_MS old, since it may still be loading).
 * @param {{ ended_at: string | null }} episode @param {{ from_ms: number, to_ms: number }} window @param {number} now
 */
export const covered = (episode, window, now) => (/** @type {number} */ made) => {
  return window.from_ms <= made && window.to_ms >= evidenceEnd(episode.ended_at, now) && now - made >= ARRIVAL_GRACE_MS;
};

/**
 * The longest stretch of consecutive seats each linked to the seat after it.
 * @param {readonly SweepSeat[]} seats @param {(seat: SweepSeat, next: SweepSeat) => boolean} linked
 */
function longestRun(seats, linked) {
  /** @type {SweepSeat[]} */ let best = [];
  /** @type {SweepSeat[]} */ let run = [];
  seats.slice(0, -1).forEach((seat, index) => {
    run = linked(seat, seats[index + 1]) ? [...run, seat] : [];
    if (run.length > best.length) best = run;
  });
  return best;
}

/**
 * The next seat came after this one ended (its leave, or its creation if it never left) and within LOOP_SEAT_MS of it. A seat made
 * while this one was still open is the person on another device or tab, not a replacement.
 * @param {SweepSeat} seat @param {SweepSeat} next
 */
const replaced = (seat, next) => {
  const delay = Date.parse(next.created_at) - Date.parse(seat.left_at ?? seat.created_at);
  return delay >= 0 && delay <= LOOP_SEAT_MS;
};

/** A seat that never joined, or left soon after it was made. @param {SweepSeat} seat */
const gaveUp = (seat) => seat.joined_at === null || (seat.left_at !== null && Date.parse(seat.left_at) - Date.parse(seat.created_at) <= LOOP_SEAT_MS);

/** @param {number} n */
const count = (n) => (n === 1 ? "a seat" : `${n} seats`);
