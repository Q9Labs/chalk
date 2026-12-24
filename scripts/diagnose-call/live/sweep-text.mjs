// @ts-check
/**
 * Runs `diagnose sweep` and prints it: one head line, then what separates the bad Episodes from the clean ones, then every flagged
 * Episode with its people, findings and the commands that open it, then one line per clean Episode. `--json` prints the same judgement as one object. Every line starts with a keyword.
 *
 * Names and roles are whatever a guest or a Tenant typed, so every control character (a newline, an ANSI escape, a C1 code) prints
 * as a visible `\u` escape: a name can't add a line, fake a finding or move the terminal's cursor.
 */
import { capacityLine } from "../capacity.mjs";
import { visible } from "../seats.mjs";
import { judgeSweep, parseSweep, shownEpisodes, stamp } from "./sweep.mjs";

/** @typedef {ReturnType<typeof judgeSweep>} Sweep */
/** @typedef {Sweep["episodes"][number]} JudgedEpisode */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const quoted = (/** @type {string | null} */ text) => (text === null ? "unknown" : /^[\w.-]+$/u.test(text) ? text : JSON.stringify(text));

/**
 * @param {readonly string[]} argv the arguments after `sweep`
 * @param {{ stores: import("./stores.mjs").Stores, now?: number }} options
 */
export async function runSweep(argv, { stores, now = Date.now() }) {
  const { window, person, json, strict } = parseSweep(argv, now);
  const sweep = judgeSweep(await stores.sweep(window), window, now, person);
  // --strict exits like `diagnose call --strict`: 3 when a call is broken or degraded, 2 when a missing source could hide one, else 0.
  // Folded traffic (synthetic Tenants, bursts) counts only when --tenant or --person asks for it.
  const outcomes = new Set(shownEpisodes(sweep).map((episode) => episode.outcome));
  const code = !strict ? 0 : outcomes.has("broken") || outcomes.has("degraded") ? 3 : outcomes.has("unknown") ? 2 : 0;
  if (json) return { code, out: `${JSON.stringify({ version: 1, ...sweep })}\n`, err: "" };
  return { code, out: `${renderSweep(sweep).map(visible).join("\n")}\n`, err: "" };
}

/**
 * The head line, every real Episode (flagged ones with their people, findings and next: lines, clean ones as one line), then one line
 * per synthetic Tenant and per burst Tenant, with the finding codes of a burst. Their Episodes print in full when `--tenant` names it.
 * With `--person` every matching Episode prints in full, clean or folded, so the person's call is right there.
 * @param {Sweep} sweep
 */
function renderSweep(sweep) {
  const { window, person, asof, episodes } = sweep;
  const span = `${stamp(window.from_ms)}..${stamp(window.to_ms)}`;
  const shown = shownEpisodes(sweep);
  const folded = episodes.filter((episode) => !shown.includes(episode));
  const count = (/** @type {JudgedEpisode[]} */ list, /** @type {string} */ outcome) => list.filter((episode) => episode.outcome === outcome).length;
  const counts = (/** @type {JudgedEpisode[]} */ list) => ["broken", "degraded", "unknown", "clean"].map((outcome) => `${outcome}=${count(list, outcome)}`).join(" ");
  const excluded = window.exclude.length > 0 ? ` excluded=${window.exclude.length}` : "";
  const named = person.length > 0 ? ` person=${person.map(quoted).join(",")}` : "";
  const lines = [
    `sweep window=${span} tenant=${window.tenant ?? "all"}${excluded}${named} episodes=${shown.length} ${counts(shown)} synthetic=${folded.filter((episode) => episode.traffic === "synthetic").length} burst=${folded.filter((episode) => episode.traffic === "burst").length} read=fresh asof=${asof.slice(0, 19)}Z`,
    "note: client reports are reported, not ledger-checked; clean means the rules found nothing in the rows read, not that every second was fine",
    ...outlierLines(sweep),
  ];
  for (const episode of shown) lines.push(...(person.length === 0 && episode.outcome === "clean" && episode.findings.length === 0 ? [episodeLine(episode)] : episodeBlock(episode)));
  for (const list of Map.groupBy(folded, (episode) => `${episode.traffic} ${episode.tenant}`).values()) {
    const { traffic, tenant, tenant_name } = list[0];
    const starts = list.map((episode) => Date.parse(episode.created_at));
    const span = ` from=${stamp(starts.reduce((a, b) => Math.min(a, b)))} to=${stamp(starts.reduce((a, b) => Math.max(a, b)))}`;
    const codes = traffic === "burst" ? ` codes=${[...new Set(list.flatMap((episode) => episode.findings.map((finding) => finding.code)))].join(",") || "none"}${span}` : "";
    lines.push(`${traffic} tenant=${quoted(tenant_name ?? tenant)} episodes=${list.length} ${counts(list)}${codes}${UUID.test(tenant) ? ` next: diagnose sweep --live --tenant ${tenant}` : ""}`);
  }
  if (episodes.length === 0) lines.push(person.length > 0 ? `none: no Episode open in the window had a seat named like ${person.map(quoted).join(" or ")}` : "none: no Episode was open in the window");
  return lines;
}

/** What the bad Episodes have more or less of than the clean ones, one line per attribute; nothing when a side is empty. @param {Sweep} sweep */
function outlierLines({ outliers, episodes }) {
  if (outliers === null) return [];
  const { bad, clean, fields } = outliers;
  const tenants = new Map(episodes.map((episode) => [episode.tenant, episode.tenant_name ?? episode.tenant]));
  const share = (/** @type {number} */ count, /** @type {number} */ total) => `${Math.round((100 * count) / total)}%`;
  return [
    `outliers bad=${bad} clean=${clean} ${fields.length === 0 ? "none: no attribute separates the bad calls from the clean ones by more than chance" : "note: what the bad calls, or the people in them, have more or less of than the clean ones; a lead, not a cause"}`,
    ...fields.map(({ field, by, shift, bad_total, clean_total, values }) => {
      const top = values.map((one) => `${quoted(field === "tenant" ? (tenants.get(one.value) ?? one.value) : one.value)}(${share(one.bad, bad_total)} bad ${one.bad}/${bad_total} vs ${share(one.clean, clean_total)} clean ${one.clean}/${clean_total})`);
      return `outlier field=${field} by=${by} shift=${shift.toFixed(2)} top=${top.join(",")}`;
    }),
  ];
}

/** @param {JudgedEpisode} episode */
function episodeLine(episode) {
  const ended = episode.ended_at ? `${stamp(Date.parse(episode.ended_at))}(${episode.end_reason ?? "?"})` : "open";
  return `episode ${episode.id} outcome=${episode.outcome} tenant=${quoted(episode.tenant_name ?? episode.tenant)}${episode.traffic === "real" ? "" : ` traffic=${episode.traffic}`} seats=${episode.seats} people=${episode.people.length} start=${stamp(Date.parse(episode.created_at))} end=${ended}`;
}

/** @param {JudgedEpisode} episode */
function episodeBlock(episode) {
  const selector = `--live --tenant ${episode.tenant} --episode ${episode.id}`;
  return [
    episodeLine(episode),
    ...episode.people.map(
      (person) => `  person ${quoted(person.name)} role=${person.role} seats=${person.seats} device=${person.os} browser=${person.browser} country=${person.country} rtt=${person.rtt_p50_ms ?? "?"}ms max=${person.rtt_max_ms ?? "?"}ms${person.tcp_samples > 0 ? ` tcp=${person.tcp_samples}` : ""}`,
    ),
    `  capacity ${capacityLine(episode.capacity)}`,
    ...episode.findings.map((finding) => `  ${finding.level} ${finding.code} ${finding.who}${finding.at !== "?" ? ` ${finding.at}` : ""}${finding.recovered ? " recovered" : ""} ${finding.detail}`),
    ...episode.gaps.filter((gap) => gap.blocks).map((gap) => `  gap ${gap.source} ${gap.what}`),
    ...(UUID.test(episode.tenant) ? [`  next: diagnose ${selector}`] : []),
    `  next: diagnose call ${episode.id}`,
    ...episode.findings.filter((finding) => finding.code.startsWith("recording_")).map((finding) => `  next: diagnose check --live --tenant ${episode.tenant} --recording ${finding.who.slice("recording ".length)}`),
  ];
}
