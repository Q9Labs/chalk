// @ts-check
/**
 * `diagnose sweep --live [--tenant <uuid>] [--exclude-tenant <uuid>]... [--person <name>]... [--since 30m | --from <instant> --to <instant>]`:
 * what is broken in production in a window, and for whom. `--person` keeps only the Episodes where some seat's display name holds
 * one of the given names (case-insensitive), clean or folded ones too, so an operator finds one person's call at once. It lists every Episode open in the window and judges each one with the engine
 * `diagnose call` runs (index.mjs `diagnoseRows`) over the same kind of rows, so the sweep is only a grouping view: the two cannot
 * disagree about an Episode. Each flagged Episode shows its people (role, device, browser, country, round trip) and its findings.
 *
 * A Tenant whose name says it is a prober, a load test or a bot, or an Episode whose every seat is an agent identity, is synthetic
 * traffic: the text view folds it into one line per Tenant, so a burst of synthetic calls never hides a customer's broken one. A
 * burst is the same for traffic no name gives away: at least BURST_SIZE one-seat Episodes of one Tenant, each starting within
 * BURST_GAP_MS of the one before (an app store's pre-launch devices opening a public Space every minute, say).
 *
 * A person in several calls at once (watchers.mjs) is watching them, so `own_outcome` is each Episode's outcome without that person's
 * findings; the sweep counts, orders and compares by it, and still shows the engine's `outcome`.
 *
 * `outliers` compares the bad Episodes the sweep shows with its clean ones (outliers.mjs): the device, country, Tenant or call server
 * the bad ones have in common.
 */
import { diagnoseRows } from "../index.mjs";
import { attr, normalizeRow, participantHash } from "../rows.mjs";
import { seatTelemetry } from "../seat-telemetry.mjs";
import { nameOf, peopleOf, personKey, roleOf } from "../seats.mjs";
import { familyOf, seatSilences } from "../silence.mjs";
import { dedupe } from "../sources.mjs";
import { UsageError } from "../output/page.mjs";
import { instant } from "../output/query.mjs";
import { outliersOf } from "./outliers.mjs";
import { silentPathsOf } from "./silent-paths.mjs";
import { watchersOf } from "./watchers.mjs";

/** @typedef {import("./sweep-read.mjs").SweepRead} SweepRead */
/** @typedef {import("./sweep-read.mjs").SweepWindow} SweepWindow */
/** @typedef {import("../seats.mjs").Seat} Seat */
/** @typedef {{ level: "broken" | "degraded" | "note", code: string, who: string, person: string | null, at: string, at_ms: number, detail: string, side: string, stage: string, recovered: boolean }} SweepFinding */
/** @typedef {{ name: string, role: string, seats: number, os: string, browser: string, country: string, ip: string, silent_ip: string[], id: string, rtt_p50_ms: number | null, rtt_max_ms: number | null, tcp_samples: number }} SweepPerson */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const UNITS = { m: 60_000, h: 3_600_000, d: 86_400_000 };
const LEVELS = ["broken", "degraded", "unknown"];
/** A Tenant name that says its calls are made by a machine, not a customer. */
const SYNTHETIC_TENANT = /\b(synthetic|prober?|probes?|proof|load[ _-]?test|smoke|canary|bots?)\b/iu;
const BURST_SIZE = 5;
const BURST_GAP_MS = 10 * 60_000;

const FLAGS = new Set(["--live", "--json", "--strict"]);
const VALUES = new Set(["--tenant", "--exclude-tenant", "--person", "--since", "--from", "--to"]);
const REPEATABLE = new Set(["exclude-tenant", "person"]);

/** The sweep's flags as given; only --exclude-tenant and --person may repeat. @param {readonly string[]} argv @returns {Record<string, string | true | string[]>} */
function flagsOf(argv) {
  /** @type {Record<string, any>} */
  const raw = { "exclude-tenant": [], person: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const [name, inline] = argv[index].split(/=(.*)/su);
    if (!FLAGS.has(name) && !VALUES.has(name)) throw new UsageError(`sweep takes --live, --tenant, --exclude-tenant, --person, --since or --from/--to, --json and --strict; not ${name}`);
    const value = FLAGS.has(name) ? true : (inline ?? argv[(index += 1)]);
    if (value === undefined || value === "" || (typeof value === "string" && value.startsWith("--"))) throw new UsageError(`${name} needs a value`);
    const key = name.slice(2);
    if (REPEATABLE.has(key)) raw[key].push(value);
    else if (key in raw) throw new UsageError(`${name} is given twice`);
    else raw[key] = value;
  }
  return raw;
}

/** @param {unknown} value */
const instantArg = (value) =>
  instant(String(value), () => {
    throw new UsageError("--from and --to are instants with a zone, like 2026-12-07T13:00Z");
  });

/** The window `--from`/`--to` or `--since` (30 minutes by default) names. @param {Record<string, any>} raw @param {number} now */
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

/** A Tenant id as the stores hold it: Postgres compares uuids by value, Axiom compares strings, and ids are logged lowercase. @param {string} flag @param {string} value */
function tenantId(flag, value) {
  const id = value.toLowerCase();
  if (!UUID.test(id)) throw new UsageError(`sweep ${flag} takes a tenant uuid`);
  return id;
}

/**
 * @param {readonly string[]} argv
 * @param {number} now
 * @returns {{ window: SweepWindow, person: string[], json: boolean, strict: boolean }}
 */
export function parseSweep(argv, now) {
  const raw = flagsOf(argv);
  if (raw.live !== true) throw new UsageError("sweep reads the live stores; pass --live");
  const tenant = raw.tenant === undefined ? null : tenantId("--tenant", String(raw.tenant));
  const exclude = /** @type {string[]} */ (raw["exclude-tenant"]).map((value) => tenantId("--exclude-tenant", value));
  const person = /** @type {string[]} */ (raw.person).map((value) => value.trim());
  if (person.some((value) => value === "")) throw new UsageError("--person needs a name");
  return { window: { ...spanOf(raw, now), tenant, exclude }, person, json: raw.json === true, strict: raw.strict === true };
}

/** A calendar time to the minute, `2026-12-07T14:40Z`, or `?`. @param {number} at */
export const stamp = (at) => (Number.isFinite(at) ? `${new Date(at).toISOString().slice(0, 16)}Z` : "?");

/** Synthetic when the Tenant's name says so or every seat is an agent identity. @param {string | null} tenantName @param {readonly Seat[]} seats */
const trafficOf = (tenantName, seats) => (SYNTHETIC_TENANT.test(tenantName ?? "") || (seats.length > 0 && seats.every((seat) => seat.identity_kind === "agent")) ? "synthetic" : "real");

/**
 * One person's device, browser, country, round trip and network paths, and the paths their Sync connection went silent on.
 * @param {Seat[]} seats @param {ReturnType<typeof seatTelemetry>} telemetry @param {Map<string | undefined, any[]>} rowsOf the Episode's rows by seat
 * @param {ReadonlySet<string>} silent the seats that went silent @param {string} tenant @returns {SweepPerson}
 */
function personOf(seats, telemetry, rowsOf, silent, tenant) {
  const hashes = new Set(seats.map((seat) => seat.hash));
  const rows = telemetry.filter((row) => hashes.has(row.participant));
  const set = (/** @type {"os" | "family" | "country"} */ name) => [...new Set(rows.flatMap((row) => row[name]))].join(",") || "unknown";
  const own = seats.flatMap((seat) => rowsOf.get(seat.hash) ?? []);
  const measured = rows.filter((row) => row.stats > 0 && row.rtt_p50 !== null);
  // The seat that sent stats last speaks for the person now.
  const latest = measured.toSorted((a, b) => Date.parse(a.last ?? "") - Date.parse(b.last ?? "")).at(-1);
  return {
    // The same person has the same id in every call of the sweep.
    id: participantHash(`${tenant} ${personKey(seats[0])}`).slice(0, 12),
    name: seats[0].name ?? "unnamed",
    role: roleOf(seats[0]),
    seats: seats.length,
    os: set("os"),
    browser: set("family"),
    country: set("country"),
    ip: [...new Set(own.flatMap((row) => (row.source === "sync" ? (familyOf(row) ?? []) : [])))].sort().join(",") || "unknown",
    silent_ip: [...new Set(seats.flatMap((seat) => (silent.has(seat.hash) ? seatSilences(rowsOf.get(seat.hash) ?? []).flatMap((one) => one.family ?? []) : [])))],
    rtt_p50_ms: latest ? Math.round(Number(latest.rtt_p50)) : null,
    rtt_max_ms: measured.reduce((high, row) => (row.rtt_max === null ? high : Math.max(high ?? -Infinity, row.rtt_max)), /** @type {number | null} */ (null)),
    tcp_samples: rows.reduce((sum, row) => sum + row.tcp, 0),
  };
}

/**
 * The engine's finding as one sweep line. `person` is the first seat of whoever it is about, because two people can share a name.
 * @param {any} finding @param {Map<string, string>} names @param {Map<string, string>} persons
 */
function lineOf(finding, names, persons) {
  const who = finding.who ?? (finding.participant ? (names.get(finding.participant) ?? `seat ${finding.participant.slice(0, 8)}`) : "the call");
  const detail = finding.cause === finding.experience ? finding.experience : `${finding.experience}; ${finding.cause}`;
  return /** @type {SweepFinding} */ ({
    level: finding.level,
    code: finding.kind,
    who,
    person: persons.get(finding.participant) ?? finding.participant ?? null,
    at: stamp(finding.from),
    at_ms: Number.isFinite(finding.from) ? finding.from : null,
    detail,
    side: finding.side,
    stage: finding.stage,
    recovered: finding.recovered,
  });
}

/**
 * One Episode of the window, judged by the engine over its own rows.
 * @param {Record<string, any>} episode its database row @param {any[]} rows its normalized rows @param {SweepRead} read @param {number} now
 */
function judgeEpisode(episode, rows, read, now) {
  const id = String(episode.episode_id);
  const started = Date.parse(episode._time);
  const early = started < read.read.from_ms ? [{ source: "axiom", blocks: false, what: `the Episode began at ${stamp(started)}, before the sweep's read from ${stamp(read.read.from_ms)}, so its first part was not read` }] : [];
  const result = diagnoseRows(id, dedupe(rows), [...read.gaps, ...early], { now, read: read.read });
  const names = new Map(result.seats.map((seat) => [seat.hash, nameOf([seat])]));
  const persons = new Map(peopleOf(result.seats).flatMap((seats) => seats.map((seat) => [seat.hash, seats[0].hash])));
  const telemetry = seatTelemetry(rows);
  const rowsOf = Map.groupBy(rows, (row) => row.participant);
  const silent = new Set(result.findings.filter((finding) => finding.kind === "sync_silent" && !finding.benign).map((finding) => finding.participant));
  const placed = rows
    .filter((row) => row.event === "chalk_sfu.placed")
    .toSorted((a, b) => a.time - b.time)
    .at(-1);
  const judged = {
    id,
    tenant: String(episode.tenant_id ?? "unknown"),
    tenant_name: episode.tenant_name ?? null,
    traffic: /** @type {"real" | "synthetic" | "burst"} */ (trafficOf(episode.tenant_name ?? null, result.seats)),
    space: episode.space_id ?? "unknown",
    created_at: episode._time,
    ended_at: episode.ended_at ?? null,
    end_reason: episode.end_reason ?? null,
    seats: result.seats.length,
    outcome: result.outcome,
    own_outcome: result.outcome,
    plane: /** @type {string | null} */ (result.plane?.provider ?? null),
    region: /** @type {string | null} */ ((placed && attr(placed, "sfu_region")) ?? null),
    capacity: result.capacity,
    findings: result.findings.map((finding) => lineOf(finding, names, persons)),
    gaps: result.gaps,
    people: peopleOf(result.seats).map((seats) => personOf(seats, telemetry, rowsOf, silent, String(episode.tenant_id))),
    names: [...new Set(result.seats.flatMap((seat) => seat.name ?? []))],
  };
  return { judged, watched: { id, tenant: judged.tenant, ended_ms: episode.ended_at ? Date.parse(episode.ended_at) : now, seats: result.seats, findings: result.findings, gaps: result.gaps } };
}

/** Whether an Episode had a seat whose display name holds one of the names, case-insensitively; true when none is asked for. @param {{ names: string[] }} episode @param {readonly string[]} person */
const hasPerson = (episode, person) => person.length === 0 || episode.names.some((name) => person.some((query) => name.toLowerCase().includes(query.toLowerCase())));

/**
 * Runs of one-seat Episodes of one Tenant, each starting within BURST_GAP_MS of the one before, at least BURST_SIZE long.
 * @param {ReturnType<typeof judgeEpisode>["judged"][]} episodes
 */
function bursts(episodes) {
  const single = episodes.filter((episode) => episode.traffic === "real" && episode.seats === 1);
  const runs = [];
  for (const list of Map.groupBy(single, (episode) => episode.tenant).values()) {
    let run = [];
    for (const episode of list.toSorted((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))) {
      if (run.length > 0 && Date.parse(episode.created_at) - Date.parse(run.at(-1).created_at) > BURST_GAP_MS) run = [];
      if (run.length === 0) runs.push(run);
      run.push(episode);
    }
  }
  return runs.filter((run) => run.length >= BURST_SIZE);
}

/**
 * The Episodes the sweep shows in full and answers for: the real ones, or every one when `--tenant` names their Tenant or `--person`
 * names someone in them. The rest is folded traffic.
 * @template {{ traffic: string }} E
 * @param {{ window: SweepWindow, person: readonly string[], episodes: E[] }} sweep
 */
export const shownEpisodes = ({ window, person, episodes }) => (window.tenant !== null || person.length > 0 ? episodes : episodes.filter((episode) => episode.traffic === "real"));

/**
 * Every Episode of the window, judged, flagged ones first; with `person`, only those where a seat's name holds one of the names.
 * Bursts are found before that filter, so an Episode keeps the traffic it has in the unfiltered sweep.
 * @param {SweepRead} read
 * @param {SweepWindow} window
 * @param {number} now
 * @param {readonly string[]} [person]
 */
export function judgeSweep(read, window, now, person = []) {
  const rows = [...read.db.map((row) => normalizeRow(row, "db")), ...read.logs.map((row) => normalizeRow(row))];
  const byEpisode = Map.groupBy(rows, (row) => row.episode);
  const rank = (/** @type {string} */ outcome) => (LEVELS.includes(outcome) ? LEVELS.indexOf(outcome) : LEVELS.length);
  const time = (/** @type {string} */ at) => Date.parse(at) || 0;
  const results = read.db.filter((row) => row.event === "db.episode").map((episode) => judgeEpisode(episode, byEpisode.get(episode.episode_id) ?? [], read, now));
  const judged = results.map((result) => result.judged);
  const { watchers, outcomes } = watchersOf(results.map((result) => result.watched));
  for (const episode of judged) episode.own_outcome = outcomes.get(episode.id) ?? episode.outcome;
  for (const burst of bursts(judged)) for (const episode of burst) episode.traffic = "burst";
  const episodes = judged.filter((episode) => hasPerson(episode, person)).sort((a, b) => rank(a.own_outcome) - rank(b.own_outcome) || rank(a.outcome) - rank(b.outcome) || time(a.created_at) - time(b.created_at) || a.id.localeCompare(b.id));
  const shown = shownEpisodes({ window, person, episodes });
  return { window, person: [...person], asof: new Date(now).toISOString(), read: read.read, watchers, silences: silentPathsOf(shown.flatMap((episode) => episode.people)), outliers: outliersOf(shown.map((episode) => ({ ...episode, outcome: episode.own_outcome }))), episodes };
}
