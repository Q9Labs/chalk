// @ts-check
/**
 * Deploys as the diagnosis sees them, from the `release.deployed` rows scripts/observability/emit-deploy-marker.mjs writes: which
 * deploy came before a call went wrong, and how calls did before and after one. Everything here is pure; `diagnose call` reads the
 * rows in sources.mjs and `diagnose release` in live/release.mjs.
 *
 * A deploy near a failure is context and never a cause: no finding or outcome rests on it. No row does not prove no deploy, because
 * the marker is written fail-open.
 */
import { attr, number } from "./rows.mjs";
import { percentile } from "./unmute.mjs";

/** @typedef {{ id: string, service: string, environment: string, commit: string, release: string | null, status: string, url: string | null, actor: string | null, started_ms: number, at_ms: number }} Release `at_ms` is when the deploy ended */
/** @typedef {{ created_at: string, ended_at: string | null, outcome: string }} JudgedEpisode */
/** @typedef {{ at_ms: number, ms: number }} UnmuteLeg */

const EVENT = "release.deployed";
/** The rows of every deploy in a query's window. */
export const RELEASE_QUERY = `where ['attributes.name'] == '${EVENT}'`;
/** A deploy further back than this is not offered as context for a failure. */
export const LOOKBACK_MS = 24 * 3_600_000;

/** @param {any} row a normalized row */
export const isRelease = (row) => attr(row, "name") === EVENT;

/** @param {readonly any[]} rows normalized rows @returns {Release[]} */
export function releasesOf(rows) {
  const text = (/** @type {any} */ row, /** @type {string} */ name) => (attr(row, name) === undefined ? null : String(attr(row, name)));
  return rows.filter(isRelease).map((row) => ({
    id: row.id,
    service: text(row, "module") ?? "unknown",
    environment: text(row, "env") ?? "unknown",
    commit: text(row, "release_sha") ?? "unknown",
    release: text(row, "release_id"),
    status: text(row, "release_status") ?? "unknown",
    url: text(row, "run_url"),
    actor: text(row, "actor"),
    started_ms: row.time - (number(row, "duration_ms") ?? 0),
    at_ms: row.time,
  }));
}

/** The last deploy of each service that began in the `within` before `at_ms`, newest first. A deploy cuts calls before it finishes, so its start decides. @param {readonly Release[]} releases @param {number} at_ms @param {number} [within] */
export function deploysBefore(releases, at_ms, within = LOOKBACK_MS) {
  const earlier = releases.filter((release) => release.started_ms <= at_ms && release.started_ms >= at_ms - within).toSorted((a, b) => b.started_ms - a.started_ms);
  return [...Map.groupBy(earlier, (release) => release.service).values()].map((list) => list[0]);
}

/**
 * The deploys to show beside a call that went wrong: each service's last one before the call's last fault, so one that landed during
 * the call and cut it is there too. A call with no fault has none.
 * @param {readonly Release[]} releases
 * @param {readonly { from: number, benign: boolean }[]} findings
 * @param {number} started when the Episode began, for a fault whose rows give no time
 */
export function deploysBehind(releases, findings, started) {
  const faults = findings.filter((finding) => !finding.benign);
  if (faults.length === 0) return [];
  const times = faults.map((finding) => finding.from).filter(Number.isFinite);
  return deploysBefore(releases, times.length > 0 ? Math.max(...times) : started);
}

/** @param {number} ms */
const span = (ms) => (ms < 90 * 60_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);

/** One summary line for a deploy, placed against the Episode's start. @param {Release} release @param {number} started */
export function releaseLine(release, started) {
  const when = Number.isFinite(started) ? (release.started_ms < started ? `${span(started - release.started_ms)} before the Episode began` : `${span(release.started_ms - started)} into the Episode`) : "before the fault";
  const at = new Date(release.started_ms).toISOString().replace("T", " ").slice(0, 19);
  return `Release: ${release.service} ${release.status.replaceAll("_", " ")} in ${release.environment}, started ${at} UTC, ${when}, commit ${release.commit.slice(0, 8)}${release.url ? `, ${release.url}` : ""} [${release.id}]`;
}

/** @param {readonly JudgedEpisode[]} episodes */
function countsOf(episodes) {
  const count = (/** @type {string} */ outcome) => episodes.filter((episode) => episode.outcome === outcome).length;
  const [broken, degraded, unknown] = ["broken", "degraded", "unknown"].map(count);
  // An Episode the rows cannot judge says nothing about the deploy, so it is counted and left out of the rate.
  const judged = episodes.length - unknown;
  return { episodes: episodes.length, broken, degraded, unknown, fault_rate: judged === 0 ? null : (broken + degraded) / judged };
}

/** @param {number | null} after @param {number | null} before */
const change = (after, before) => (after === null || before === null ? null : after - before);

/**
 * How calls did in the same length of time before a deploy started and after it ended. An Episode belongs to the side it began on; one
 * that was open while the deploy ran is counted apart as `across`, because the deploy itself may have cut it. Unmutes are placed by
 * their own time. A window that is not over yet shortens both sides, so they stay comparable.
 * @param {{ started_ms: number, at_ms: number, window_ms: number, now: number, episodes: readonly JudgedEpisode[], unmutes: readonly UnmuteLeg[] }} input
 */
export function impactOf({ started_ms, at_ms, window_ms, now, episodes, unmutes }) {
  const width = Math.max(0, Math.min(window_ms, now - at_ms));
  const side = (/** @type {number} */ from_ms, /** @type {number} */ to_ms, /** @type {readonly JudgedEpisode[]} */ among) => {
    const inside = (/** @type {number} */ time) => time >= from_ms && time < to_ms;
    const legs = unmutes.filter((unmute) => inside(unmute.at_ms)).map((unmute) => unmute.ms);
    return { from_ms, to_ms, ...countsOf(among.filter((episode) => inside(Date.parse(episode.created_at)))), unmutes: legs.length, unmute_p95_ms: percentile(legs, 0.95) ?? null };
  };
  const openAcross = (/** @type {JudgedEpisode} */ episode) => Date.parse(episode.created_at) < at_ms && (episode.ended_at === null || Date.parse(episode.ended_at) >= started_ms);
  const settled = episodes.filter((episode) => !openAcross(episode));
  const before = side(started_ms - width, started_ms, settled);
  const after = side(at_ms, at_ms + width, settled);
  return {
    window_ms: width,
    before,
    across: countsOf(episodes.filter(openAcross)),
    after,
    delta: { fault_rate: change(after.fault_rate, before.fault_rate), unmute_p95_ms: change(after.unmute_p95_ms, before.unmute_p95_ms) },
  };
}
