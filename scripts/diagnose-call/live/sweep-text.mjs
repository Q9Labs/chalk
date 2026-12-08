// @ts-check
// fallow-ignore-file complexity -- the CRAP estimate assumes no coverage; live/sweep.test.mjs drives each window, finding and line shape through the CLI.
/**
 * Runs `diagnose sweep` and prints it: one head line, then every flagged Episode with its people, findings and the commands that open
 * it, then one line per clean Episode. `--json` prints the same judgement as one object. Every line starts with a keyword.
 *
 * Names and roles are whatever a guest or a Tenant typed, so every control character (a newline, an ANSI escape, a C1 code) prints
 * as a visible `\u` escape: a name can't add a line, fake a finding or move the terminal's cursor.
 */
import { clock, judgeSweep, parseSweep } from "./sweep.mjs";

/** @typedef {ReturnType<typeof judgeSweep>} Sweep */
/** @typedef {Sweep["episodes"][number]} JudgedEpisode */

// oxlint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu;
const visible = (/** @type {string} */ line) => line.replace(CONTROL, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const quoted = (/** @type {string | null} */ text) => (text === null ? "unknown" : /^[\w.-]+$/u.test(text) ? text : JSON.stringify(text));

/**
 * @param {readonly string[]} argv the arguments after `sweep`
 * @param {{ stores: import("./stores.mjs").Stores, now?: number }} options
 */
export async function runSweep(argv, { stores, now = Date.now() }) {
  const { window, json, strict } = parseSweep(argv, now);
  const sweep = judgeSweep(await stores.sweep(window), window, now);
  const flagged = sweep.episodes.filter((episode) => episode.outcome !== "clean");
  const code = strict && flagged.length > 0 ? 3 : 0;
  if (json) return { code, out: `${JSON.stringify({ version: 1, ...sweep })}\n`, err: "" };
  return { code, out: `${renderSweep(sweep).map(visible).join("\n")}\n`, err: "" };
}

/** @param {Sweep} sweep */
function renderSweep({ window, asof, episodes }) {
  const span = `${new Date(window.from_ms).toISOString().slice(0, 16)}Z..${new Date(window.to_ms).toISOString().slice(0, 16)}Z`;
  const count = (/** @type {string} */ outcome) => episodes.filter((episode) => episode.outcome === outcome).length;
  const lines = [
    `sweep window=${span} tenant=${window.tenant ?? "all"} episodes=${episodes.length} broken=${count("broken")} degraded=${count("degraded")} clean=${count("clean")} read=fresh asof=${asof.slice(0, 19)}Z`,
    "note: client reports are reported, not ledger-checked; clean means no report arrived, not that the call was healthy",
  ];
  for (const episode of episodes) lines.push(...(episode.outcome === "clean" && episode.findings.length === 0 ? [episodeLine(episode)] : episodeBlock(episode)));
  if (episodes.length === 0) lines.push("none: no Episode was open in the window");
  return lines;
}

/** @param {JudgedEpisode} episode */
function episodeLine(episode) {
  const ended = episode.ended_at ? `${clock(Date.parse(episode.ended_at))}(${episode.end_reason ?? "?"})` : "open";
  return `episode ${episode.id} outcome=${episode.outcome} tenant=${quoted(episode.tenant_name ?? episode.tenant)} seats=${episode.seats} people=${episode.people.length} start=${clock(Date.parse(episode.created_at))} end=${ended}`;
}

/** @param {JudgedEpisode} episode */
function episodeBlock(episode) {
  const selector = `--live --tenant ${episode.tenant} --episode ${episode.id}`;
  return [
    episodeLine(episode),
    ...episode.people.map(
      (person) => `  person ${quoted(person.name)} role=${person.role} seats=${person.seats} device=${person.os} browser=${person.browser} country=${person.country} rtt=${person.rtt_p50_ms ?? "?"}ms max=${person.rtt_max_ms ?? "?"}ms${person.tcp_samples > 0 ? ` tcp=${person.tcp_samples}` : ""}`,
    ),
    ...episode.findings.map((finding) => `  ${finding.level} ${finding.code} ${finding.who}${finding.at ? ` ${finding.at}` : ""} ${finding.detail}`),
    ...(UUID.test(episode.tenant) ? [`  next: diagnose ${selector}`] : []),
    `  next: diagnose call ${episode.id}`,
    ...episode.findings.filter((finding) => finding.code.startsWith("recording_")).map((finding) => `  next: diagnose check --live --tenant ${episode.tenant} --recording ${finding.who.slice("recording ".length)}`),
  ];
}
