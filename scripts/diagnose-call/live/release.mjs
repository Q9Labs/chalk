// @ts-check
/**
 * `diagnose release [--service <name>] [--at <instant>] [--window 30m] [--json]`: how calls did before and after a deploy. It takes
 * the last deploy that ended (of `--service`, when given), or the moment `--at` names for a deploy that left no marker, reads the
 * window on both sides with the sweep's reader and judge, and compares the two (releases.mjs `impactOf`). Synthetic traffic and
 * bursts are left out: every production release runs its own proof calls right after it, which would count for one side only.
 */
import { UsageError } from "../output/page.mjs";
import { instant } from "../output/query.mjs";
import { normalizeRow } from "../rows.mjs";
import { impactOf, releasesOf } from "../releases.mjs";
import { unmutesOf } from "../unmute.mjs";
import { judgeSweep, stamp } from "./sweep.mjs";

/** @typedef {import("../releases.mjs").Release} Release */
/** @typedef {ReturnType<typeof impactOf>} Impact */
/** @typedef {{ service: string | null, at_ms: number | null, window_ms: number, json: boolean }} ReleaseQuery */

const UNITS = { m: 60_000, h: 3_600_000 };
const MAX_WINDOW_MS = 24 * UNITS.h;
/** How far back the last deploy is looked for. */
const SEARCH_MS = 14 * 86_400_000;

/** @param {readonly string[]} argv @returns {ReleaseQuery} */
function parseRelease(argv) {
  /** @type {Record<string, string>} */
  const raw = {};
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const [name, inline] = argv[index].split(/=(.*)/su);
    // The command only reads the live stores, so `--live`, which sweep needs, is taken and changes nothing.
    if (name === "--live") continue;
    if (name === "--json") {
      json = true;
      continue;
    }
    if (!["--service", "--at", "--window"].includes(name)) throw new UsageError(`release takes --service, --at, --window and --json; not ${name}`);
    const value = inline ?? argv[(index += 1)];
    if (value === undefined || value === "" || value.startsWith("--")) throw new UsageError(`${name} needs a value`);
    if (name in raw) throw new UsageError(`${name} is given twice`);
    raw[name] = value;
  }
  const window = /^(\d+)([mh])$/u.exec(raw["--window"] ?? "30m");
  const window_ms = window === null ? 0 : Number(window[1]) * UNITS[/** @type {"m" | "h"} */ (window[2])];
  if (window_ms < 1 || window_ms > MAX_WINDOW_MS) throw new UsageError("--window takes minutes or hours up to a day, like 30m or 1h");
  const at_ms =
    raw["--at"] === undefined
      ? null
      : instant(raw["--at"], () => {
          throw new UsageError("--at is an instant with a zone, like 2026-12-07T13:00Z");
        });
  return { service: raw["--service"] ?? null, at_ms, window_ms, json };
}

/**
 * @param {readonly string[]} argv the arguments after `release`
 * @param {{ stores: import("./stores.mjs").Stores, now?: number }} options
 */
export async function runRelease(argv, { stores, now = Date.now() }) {
  const query = parseRelease(argv);
  if (query.at_ms !== null && query.at_ms >= now) throw new UsageError("--at must be in the past");
  const known = await marked(stores, query, now);
  const release = query.at_ms === null ? (known.filter((one) => query.service === null || one.service === query.service).at(-1) ?? null) : null;
  const at_ms = query.at_ms ?? release?.at_ms;
  if (at_ms === undefined) return { code: 0, out: `none: no ${query.service ?? "service's"} deploy left a marker in the last ${SEARCH_MS / 86_400_000} days; pass --at <instant> to compare around a known time\n`, err: "" };
  const started_ms = release?.started_ms ?? at_ms;
  // The window picks the calls to compare. Their rows are read to each call's own end, or a long call after the deploy would look clean.
  const window = { from_ms: started_ms - query.window_ms, to_ms: Math.min(now, at_ms + query.window_ms), tenant: null, exclude: [], follow_until_ms: now };
  const read = await stores.sweep(window);
  const { episodes } = judgeSweep(read, window, now);
  const real = episodes.filter((episode) => episode.traffic === "real");
  const impact = impactOf({ started_ms, at_ms, window_ms: query.window_ms, now, episodes: real.map((episode) => ({ ...episode, outcome: episode.own_outcome })), unmutes: legsOf(read, new Set(real.map((episode) => episode.id))) });
  const nearby = known.filter((one) => one !== release && Math.abs(one.at_ms - at_ms) <= query.window_ms);
  const result = { at: new Date(at_ms).toISOString(), release, nearby, left_out: episodes.length - real.length, impact };
  return { code: 0, out: query.json ? `${JSON.stringify({ version: 1, ...result })}\n` : `${render(result, query, now).join("\n")}\n`, err: "" };
}

/** The deploys that left a marker, oldest first: around `--at`, or over the whole search. @param {import("./stores.mjs").Stores} stores @param {ReleaseQuery} query @param {number} now */
async function marked(stores, { at_ms, window_ms }, now) {
  const rows = await stores.releases(at_ms === null ? { from_ms: now - SEARCH_MS, to_ms: now } : { from_ms: at_ms - window_ms, to_ms: Math.min(now, at_ms + window_ms) });
  return releasesOf(rows.map((row) => normalizeRow(row))).sort((a, b) => a.at_ms - b.at_ms);
}

/**
 * The node's own leg of each unmute, from the first voiced packet it received to the first it sent on: the leg `unmute_slow` judges,
 * since the time before it holds how long the speaker took to start talking.
 * @param {import("./sweep-read.mjs").SweepRead} read
 * @param {ReadonlySet<string>} episodes
 */
function legsOf(read, episodes) {
  const rows = read.logs.map((row) => normalizeRow(row)).filter((row) => row.source === "sfu" && episodes.has(row.episode));
  return [...Map.groupBy(rows, (row) => row.episode).values()].flatMap((own) =>
    unmutesOf({ rows: own })
      .unmutes.flatMap((/** @type {any} */ unmute) => unmute.forwards.map((/** @type {any} */ forward) => ({ at_ms: unmute.at, ms: forward.forwardMs })))
      .filter((/** @type {{ ms: number }} */ leg) => Number.isFinite(leg.ms)),
  );
}

const percent = (/** @type {number | null} */ share) => (share === null ? "unknown" : `${Math.round(share * 100)}%`);
const signed = (/** @type {number | null} */ value, /** @type {string} */ unit) => (value === null ? "unknown" : `${value > 0 ? "+" : ""}${Math.round(value)}${unit}`);

/** @param {Release} release */
const describe = (release) =>
  `service=${release.service} status=${release.status} env=${release.environment} started=${stamp(release.started_ms)} ended=${stamp(release.at_ms)} commit=${release.commit.slice(0, 8)}${release.release ? ` release=${release.release}` : ""}${release.actor ? ` actor=${release.actor}` : ""}${release.url ? ` run=${release.url}` : ""}`;

/** @param {{ at: string, release: Release | null, nearby: Release[], left_out: number, impact: Impact }} result @param {ReleaseQuery} query @param {number} now */
function render({ at, release, nearby, left_out, impact }, query, now) {
  const { before, across, after, delta } = impact;
  const counts = (/** @type {Impact["across"]} */ side) => `episodes=${side.episodes} broken=${side.broken} degraded=${side.degraded} unknown=${side.unknown} fault_rate=${percent(side.fault_rate)}`;
  const side = (/** @type {Impact["before"]} */ one) => `${stamp(one.from_ms)}..${stamp(one.to_ms)} ${counts(one)} unmute_p95=${one.unmute_p95_ms === null ? "unknown" : `${Math.round(one.unmute_p95_ms)}ms`} unmutes=${one.unmutes}`;
  return [
    release ? `release ${describe(release)}` : `release at=${stamp(Date.parse(at))} (named by --at)`,
    `before ${side(before)}`,
    `after ${side(after)}`,
    `across ${counts(across)} (open while the deploy ran, in neither side)`,
    `delta fault_rate=${signed(delta.fault_rate === null ? null : delta.fault_rate * 100, "pp")} unmute_p95=${signed(delta.unmute_p95_ms, "ms")}`,
    ...nearby.map((one) => `nearby ${describe(one)}`),
    ...(impact.window_ms < query.window_ms ? [`note: only ${Math.floor(impact.window_ms / 60_000)} min have passed since the deploy, so both sides are cut to that`] : []),
    `note: ${left_out} synthetic or burst Episodes left out; a difference beside a deploy is a lead, not proof the deploy caused it`,
    `next: diagnose sweep --live --from ${new Date(after.from_ms).toISOString()} --to ${new Date(Math.min(now, after.to_ms)).toISOString()}`,
  ];
}
