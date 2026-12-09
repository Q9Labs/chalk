// @ts-check
// fallow-ignore-file complexity -- the CRAP estimate assumes no coverage; live/sweep.test.mjs drives each window, finding and line shape through the CLI.
/**
 * `diagnose sweep --live [--tenant <uuid>] [--since 30m | --from <instant> --to <instant>]`: what is broken in production in a window,
 * and for whom. It lists every Episode open in the window, flags the ones with a finding, and shows each person's role, device,
 * browser, country and round trip, so one command answers "who, on which device, had which problem".
 *
 * Findings, from what sweep-read.mjs reads:
 * - broken: a client failure report the connection-report alert classifies (join, media start, recovery exhausted, stuck audio,
 *   projection mismatch). Client reports are reported, not ledger-checked: the sweep does not ask the telemetry ledger whether it
 *   holds every row, so a quiet Episode is "clean", which says no report arrived, never that the call was healthy.
 * - broken: a Recording that failed. degraded: a Recording still not completed an hour after its Episode ended, unless it is an
 *   on-demand Tenant's capture waiting in `capture_complete` for someone to ask for its render.
 * - broken: `autoplay_blocked`, a stuck-audio report whose play() the browser refused (NotAllowedError): the viewer hears nothing until
 *   they click the page.
 * - degraded: a seat whose client tried to reconnect, whose Sync socket closed with a code other than 1000 or 1001, whose media ran
 *   over TCP, or whose median round trip is above the call verdict's healthy one.
 * - note: telemetry the API refused for a seat (`participant_gone` is a seat that had already left).
 * - note: `seat`, one line per seat of a person who had more than one seat or whose seat failed to join (seat-story.mjs): how long
 *   they were away, why each failed join failed and how each seat ended. A leave reason is `left` whether the person meant to leave,
 *   reloaded the page or gave up on a broken call, so a rejoin alone does not mark the call; the client failures beside it do.
 * - note: a ghost seat, one the same person got right after leaving that never joined and expired.
 * - degraded: `never_arrived`, a person whose seats no browser ever sent telemetry for; broken: `mic_denied_loop`, a person whose
 *   seats kept reporting the microphone permission denied (arrival.mjs).
 */
import { readFileSync } from "node:fs";
import { participantHash } from "../rows.mjs";
import { UsageError } from "../output/page.mjs";
import { instant } from "../output/query.mjs";
import { arrivalFindings, covered } from "./arrival.mjs";
import { seatStories } from "./seat-story.mjs";
import { timeMs } from "./sweep-read.mjs";

/** @typedef {import("./sweep-read.mjs").SweepRead} SweepRead */
/** @typedef {import("./sweep-read.mjs").SweepEpisode} SweepEpisode */
/** @typedef {import("./sweep-read.mjs").SweepSeat} SweepSeat */
/** @typedef {import("./sweep-read.mjs").SweepWindow} SweepWindow */
/** @typedef {{ level: "broken" | "degraded" | "note", code: string, who: string, at: string, at_ms: number, detail: string }} SweepFinding */
/** @typedef {{ name: string, role: string, seats: number, os: string, browser: string, country: string, rtt_p50_ms: number | null, rtt_max_ms: number | null, tcp_samples: number }} SweepPerson */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const UNITS = { m: 60_000, h: 3_600_000, d: 86_400_000 };
/** A Recording still not completed this long after its Episode ended is reported. */
const RECORDING_DUE_MS = 3_600_000;
/** The round trip a call stays healthy under, shared with the call report and the post-call verdict. */
const { healthy_rtt_ms: HEALTHY_RTT_MS } = JSON.parse(readFileSync(new URL("../../../infrastructure/observability/production-alerts/call-verdict.json", import.meta.url), "utf8"));
/** A stuck receive whose play() the browser refused with this error is an autoplay block: it plays after the viewer's next click. */
const AUTOPLAY_REFUSED = "NotAllowedError";
const REPORTED = "(reported, not ledger-checked)";
/** A seat created this soon after the same person's seat left, which never joins, is a ghost seat. */
const GHOST_GAP_MS = 10_000;
const LEVELS = ["broken", "degraded"];
const RANK = /** @type {const} */ (["broken", "degraded", "note"]);
const REPORT_FACTS = /** @type {const} */ (["source", "receive_state", "play_result", "media_error_kind", "media_error_step"]);

const FLAGS = new Set(["--live", "--json", "--strict"]);
const VALUES = new Set(["--tenant", "--since", "--from", "--to"]);

/** The sweep's flags as given. @param {readonly string[]} argv @returns {Record<string, string | true>} */
function flagsOf(argv) {
  /** @type {Record<string, string | true>} */
  const raw = {};
  for (let index = 0; index < argv.length; index += 1) {
    const [name, inline] = argv[index].split(/=(.*)/su);
    if (!FLAGS.has(name) && !VALUES.has(name)) throw new UsageError(`sweep takes --live, --tenant, --since or --from/--to, --json and --strict; not ${name}`);
    const value = FLAGS.has(name) ? true : (inline ?? argv[(index += 1)]);
    if (value === undefined || value === "") throw new UsageError(`${name} needs a value`);
    raw[name.slice(2)] = value;
  }
  return raw;
}

/** @param {unknown} value */
const instantArg = (value) =>
  instant(String(value), () => {
    throw new UsageError("--from and --to are instants with a zone, like 2026-12-07T13:00Z");
  });

/** The window `--from`/`--to` or `--since` (30 minutes by default) names. @param {Record<string, string | true>} raw @param {number} now */
function spanOf(raw, now) {
  if (raw.from === undefined && raw.to === undefined) {
    const since = /^(\d+)([mhd])$/u.exec(String(raw.since ?? "30m"));
    if (since === null || Number(since[1]) < 1) throw new UsageError("--since takes minutes, hours or days, like 30m, 2h or 1d");
    return { from_ms: now - Number(since[1]) * UNITS[/** @type {"m"|"h"|"d"} */ (since[2])], to_ms: now };
  }
  if (raw.since !== undefined || raw.from === undefined || raw.to === undefined) throw new UsageError("use --since, or both --from and --to");
  const span = { from_ms: instantArg(raw.from), to_ms: instantArg(raw.to) };
  if (span.to_ms <= span.from_ms) throw new UsageError("--to must be after --from");
  return span;
}

/**
 * @param {readonly string[]} argv
 * @param {number} now
 * @returns {{ window: SweepWindow, json: boolean, strict: boolean }}
 */
export function parseSweep(argv, now) {
  const raw = flagsOf(argv);
  if (raw.live !== true) throw new UsageError("sweep reads the live stores; pass --live");
  // Postgres compares uuids by value, Axiom compares strings, and ids are logged lowercase.
  const tenant = raw.tenant === undefined ? null : String(raw.tenant).toLowerCase();
  if (tenant !== null && !UUID.test(tenant)) throw new UsageError("sweep --tenant takes a tenant uuid");
  return { window: { ...spanOf(raw, now), tenant }, json: raw.json === true, strict: raw.strict === true };
}

const ms = timeMs;
export const clock = (/** @type {number} */ at) => (Number.isFinite(at) ? `${new Date(at).toISOString().slice(11, 16)}Z` : "?");

/**
 * The role a Tenant gave a person: `role` in the seat's metadata, else the kind in a metadata value shaped `<kind>:<id>` (Tuition
 * Highway's principal keys are `teacher:…`, `student:…`, `user:…`), with Chalk's own role after it.
 * @param {SweepSeat} seat
 */
export function roleOf(seat) {
  const metadata = seat.metadata ?? {};
  const kind = typeof metadata.role === "string" ? metadata.role : Object.values(metadata).flatMap((value) => (typeof value === "string" ? (/^([a-z_]+):\S+$/iu.exec(value)?.[1] ?? []) : []))[0];
  return [kind, seat.role].filter(Boolean).join("/") || "unknown";
}

/**
 * One person across their seats: the identity or account, else the name with the metadata the Tenant gave the seat (Tuition Highway
 * puts its own principal key there). A guest with neither, like a public-link guest, is only their seat: two such guests can share a name.
 * @param {SweepSeat} seat
 */
const personKey = (seat) => seat.identity ?? seat.account ?? (seat.metadata && Object.keys(seat.metadata).length > 0 ? `${seat.name}|${JSON.stringify(seat.metadata)}` : `seat:${seat.participant}`);

/**
 * @param {SweepEpisode} episode
 * @param {SweepRead} read
 * @param {SweepWindow} window
 * @param {number} now
 */
function judgeEpisode(episode, read, window, now) {
  const people = new Map(/** @type {[string, SweepSeat[]][]} */ ([]));
  for (const seat of episode.seats) people.set(personKey(seat), [...(people.get(personKey(seat)) ?? []), seat]);
  const nameOf = new Map(episode.seats.map((seat) => [participantHash(seat.participant), `"${seat.name ?? "unnamed"}"`]));
  const who = (/** @type {string} */ hash) => nameOf.get(hash) ?? `seat ${hash.slice(0, 8)}`;
  const telemetry = read.telemetry.filter((row) => row.episode_id === episode.id);
  const findings = [
    ...[...people.values()].flatMap((seats) => [...ghostSeats(seats), ...seatStories(seats, telemetry, finding), ...arrivalFindings(seats, telemetry, finding, covered(episode, window, now))]),
    ...reportFindings(
      read.reports.filter((row) => row.episode_id === episode.id),
      who,
    ),
    ...telemetry.flatMap((row) => signalFindings(row, who(row.participant))),
    ...recordingFindings(episode, now),
  ].sort((a, b) => RANK.indexOf(a.level) - RANK.indexOf(b.level) || a.at_ms - b.at_ms);
  const outcome = RANK.find((level) => level !== "note" && findings.some((one) => one.level === level)) ?? "clean";
  return { ...episode, seats: episode.seats.length, outcome, findings, people: [...people.values()].map((seats) => personOf(seats, telemetry)) };
}

/** @param {SweepFinding["level"]} level @param {string} code @param {string} who @param {number} at_ms @param {string} detail @returns {SweepFinding} */
const finding = (level, code, who, at_ms, detail, at = Number.isFinite(at_ms) ? clock(at_ms) : "") => ({ level, code, who, at, at_ms, detail });

/** One broken finding per kind of report a seat sent, with how many and when. @param {import("./sweep-read.mjs").SweepReport[]} rows @param {(hash: string) => string} who */
function reportFindings(rows, who) {
  const kinds = new Map();
  for (const report of rows) {
    const facts = REPORT_FACTS.flatMap((name) => (report[name] ? [`${name}=${report[name]}`] : []));
    const key = [report.participant, report.failure, ...facts].join("|");
    kinds.set(key, { report, facts, times: [...(kinds.get(key)?.times ?? []), ms(report._time)] });
  }
  return [...kinds.values()].map(({ report, facts, times }) => {
    const [first, last] = [Math.min(...times), Math.max(...times)];
    const autoplay = report.failure === "audio_receive_stuck" && report.play_result === AUTOPLAY_REFUSED;
    const cause = autoplay ? ["the browser blocked playback until the viewer clicks the page;"] : [];
    return finding("broken", autoplay ? "autoplay_blocked" : report.failure, who(report.participant), first, [...cause, `x${times.length}`, ...facts, REPORTED].join(" "), first === last ? clock(first) : `${clock(first)}..${clock(last)}`);
  });
}

/** Each value with its count; Axiom lists at most 20, so the exact total says how many went unlisted. @param {string[]} values @param {number} [total] @returns {string} */
const tally = (values, total = values.length) => [...Map.groupBy(values, (value) => value)].map(([value, all]) => `${value}x${all.length}`).join(" ") + (total > values.length ? ` (${values.length} of ${total} listed)` : "");

/**
 * What a seat's own telemetry says about its connection: reconnects, Sync sockets that did not close cleanly, media over TCP, a
 * median round trip above the healthy one, and telemetry the API refused for it (a ghost seat's uploads come back `participant_gone`).
 * @param {import("./sweep-read.mjs").SweepSeatTelemetry} row
 * @param {string} who
 * @returns {SweepFinding[]}
 */
function signalFindings(row, who) {
  const closes = row.abnormal_closes ?? [];
  const refused = row.rejected ?? [];
  return [
    ...(row.recoveries > 0 ? [finding("degraded", "reconnect", who, Infinity, `${row.recoveries} reconnect attempts ${REPORTED}`)] : []),
    ...(closes.length > 0 ? [finding("degraded", "sync_socket_closed", who, Infinity, `close codes ${tally(closes, row.abnormal_close_count)} ${REPORTED}`)] : []),
    ...(row.tcp > 0 ? [finding("degraded", "tcp_fallback", who, Infinity, `${row.tcp} of ${row.stats} stats samples over TCP, so loss turns into delay ${REPORTED}`)] : []),
    ...(row.rtt_p50 !== null && row.rtt_p50 > HEALTHY_RTT_MS ? [finding("degraded", "high_rtt", who, Infinity, `median round trip ${Math.round(row.rtt_p50)} ms, above the healthy ${HEALTHY_RTT_MS} ms ${REPORTED}`)] : []),
    ...(refused.length > 0 ? [finding("note", "telemetry_refused", who, Infinity, `the API refused its uploads: ${tally(refused, row.rejected_count)}`)] : []),
  ];
}

/** Ghost seats of one person, in seat order. @param {SweepSeat[]} seats */
function ghostSeats(seats) {
  /** @type {SweepFinding[]} */
  const findings = [];
  const who = `"${seats[0].name ?? "unnamed"}"`;
  seats.forEach((seat, index) => {
    const before = seats.slice(0, index).findLast((earlier) => earlier.left_at !== null);
    if (index === 0 || before === undefined) return;
    const gap = ms(seat.created_at) - ms(before.left_at);
    if (seat.joined_at === null && gap >= 0 && gap <= GHOST_GAP_MS) findings.push(finding("note", "ghost_seat", who, ms(seat.created_at), `seat made ${Math.round(gap / 1000)} s after a leave (${before.left_reason ?? "no reason"}), never joined, gone at ${clock(ms(seat.left_at))}`));
  });
  return findings;
}

/** @param {SweepEpisode} episode @param {number} now @returns {SweepFinding[]} */
function recordingFindings(episode, now) {
  return episode.recordings.flatMap((recording) => {
    const jobs = (recording.jobs ?? []).map((job) => `${job.kind}=${job.state}${job.error_code ? `(${job.error_code})` : ""}`).join(" ");
    const who = `recording ${recording.id}`;
    if (recording.status === "failed") return [finding("broken", "recording_failed", who, Infinity, `${recording.failure_code ?? "no failure code"}; jobs ${jobs || "none"}`)];
    const ended = ms(episode.ended_at);
    // An on-demand Tenant's capture waits in capture_complete until someone asks for a render: that is the design, not a stall.
    const awaitingRender = recording.pipeline_state === "capture_complete" && recording.render_mode !== "automatic";
    if (recording.status === "completed" || recording.status === "deleted" || awaitingRender || !Number.isFinite(ended) || now - ended < RECORDING_DUE_MS) return [];
    return [finding("degraded", "recording_not_completed", who, Infinity, `${recording.status} ${Math.round((now - ended) / 3_600_000)} h after the Episode ended; jobs ${jobs || "none"}`)];
  });
}

/** @param {SweepSeat[]} seats @param {import("./sweep-read.mjs").SweepSeatTelemetry[]} telemetry @returns {SweepPerson} */
function personOf(seats, telemetry) {
  const hashes = new Set(seats.map((seat) => participantHash(seat.participant)));
  const rows = telemetry.filter((row) => hashes.has(row.participant));
  const set = (/** @type {"os" | "family" | "country"} */ name) => [...new Set(rows.flatMap((row) => row[name] ?? []))].join(",") || "unknown";
  const measured = rows.filter((row) => row.stats > 0 && row.rtt_p50 !== null);
  // The seat that sent stats last speaks for the person now; Axiom returns groups in no order.
  const latest = measured.toSorted((a, b) => ms(a.last) - ms(b.last)).at(-1);
  return {
    name: seats[0].name ?? "unnamed",
    role: roleOf(seats[0]),
    seats: seats.length,
    os: set("os"),
    browser: set("family"),
    country: set("country"),
    rtt_p50_ms: latest ? Math.round(Number(latest.rtt_p50)) : null,
    rtt_max_ms: measured.length > 0 ? Math.max(...measured.map((row) => Number(row.rtt_max))) : null,
    tcp_samples: rows.reduce((sum, row) => sum + row.tcp, 0),
  };
}

/**
 * Every Episode of the window judged, flagged ones first. Reports for an Episode the database did not return (it opened before the
 * look-back, or belongs to another Tenant's filter) still count, under a bare Episode.
 * @param {SweepRead} read
 * @param {SweepWindow} window
 * @param {number} now
 */
export function judgeSweep(read, window, now) {
  const known = new Set(read.episodes.map((episode) => episode.id));
  // Any client row (a failure report, stats, a socket close, a refused upload) can arrive after its Episode closed, so the Episode is
  // not in the window's rows; the late row is the news, and its own Tenant still opens the Episode.
  const named = [...read.reports, ...read.telemetry];
  const tenantOf = new Map(named.map((row) => [row.episode_id, row.tenant || window.tenant || "unknown"]));
  const strays = [...new Set(named.map((row) => row.episode_id).filter((id) => id && !known.has(id)))].map((id) => /** @type {SweepEpisode} */ ({
    id,
    tenant: tenantOf.get(id) ?? "unknown",
    tenant_name: null,
    space: "unknown",
    created_at: "",
    ended_at: null,
    end_reason: null,
    seats: [],
    recordings: [],
  }));
  const rank = (/** @type {string} */ outcome) => (LEVELS.includes(outcome) ? LEVELS.indexOf(outcome) : LEVELS.length);
  const episodes = [...read.episodes, ...strays].map((episode) => judgeEpisode(episode, read, window, now)).sort((a, b) => rank(a.outcome) - rank(b.outcome) || ms(a.created_at) - ms(b.created_at));
  return { window, asof: new Date(now).toISOString(), episodes };
}
