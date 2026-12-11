#!/usr/bin/env node
// pnpm diagnose:call <episode id> [--fixture rows.json] [--strict]
// Reads the database (including the durable media session and plane change tables, which outlive Axiom), Axiom (API, client, SFU node,
// recorder) and the Sync traces for one Episode, joins every row by id, and prints what happened to each Participant, what went wrong,
// on whose side, and which rows prove it.
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { buildCall, mediaPlane } from "./call.mjs";
import { gapsOf } from "./gaps.mjs";
import { joinByIds } from "./join.mjs";
import { render } from "./render.mjs";
import { normalizeRow } from "./rows.mjs";
import { audioSilence } from "./audio.mjs";
import { outcomeOf, ranked } from "./kinds.mjs";
import { covered } from "./live/arrival.mjs";
import { recordingFindings } from "./recordings.mjs";
import { attr } from "./rows.mjs";
import { capacityOf } from "./capacity.mjs";
import { findingsOf } from "./rules.mjs";
import { personKey, seatsOf } from "./seats.mjs";
import { signalFindings } from "./signals.mjs";
import { readSources } from "./sources.mjs";
import { timelines } from "./timeline.mjs";
import { unmuteLines, unmutesOf } from "./unmute.mjs";
import { verdictLine } from "./verdict.mjs";

export const thresholds = JSON.parse(readFileSync(new URL("../../infrastructure/observability/production-alerts/call-verdict.json", import.meta.url), "utf8"));
const EPISODE_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const USAGE = `usage: pnpm diagnose:call <episode id> [--fixture rows.json] [--strict]
environment:
  AXIOM_TOKEN            Axiom query token (required)
  AXIOM_ORG_ID           Axiom organisation id (required by personal tokens)
  CHALK_LOG_DATASET      the log dataset (required)
  CHALK_TRACE_DATASET    the trace dataset with Sync spans (default chalk-prod-traces); a token that cannot read it makes Sync a missing source
  CHALK_DATABASE_URL     a read-only database URL; without it Participants, leave reasons, leases and the durable media session outcomes are a missing source
--strict exits 3 when a bad call is found, 2 when evidence is missing and nothing bad was found, and 0 otherwise.`;

/**
 * The one engine: diagnoses one Episode from already-read rows. `diagnose call`, `diagnose sweep` (once per Episode of its window)
 * and the tests all call it, so they cannot disagree about the same rows. `read` is the span the rows were read over; a rule that
 * judges an absence (a person no browser ever sent telemetry for) judges it only when the span covers the person's whole time.
 * @param {string} episodeId
 * @param {any[]} rows
 * @param {{ source: string, blocks: boolean, what: string }[]} [sourceGaps]
 * @param {{ now?: number, read?: { from_ms: number, to_ms: number } }} [options]
 */
export function diagnoseRows(episodeId, rows, sourceGaps = [], { now = Date.now(), read = null } = {}) {
  const { joined, unjoined, stats } = joinByIds(episodeId, rows);
  const call = buildCall(joined);
  const seats = seatsOf(joined);
  const episode = { ended_at: call.episode ? (attr(call.episode, "ended_at") ?? null) : null };
  // An absence of rows is evidence only over the span the reader says its log rows cover in full; with no span, nothing is absent.
  const covers = read === null ? () => false : covered(episode, read, now);
  const found = [...findingsOf(call, thresholds), ...audioSilence(call, thresholds), ...signalFindings(call, seats, { healthyRtt: thresholds.healthy_rtt_ms, covers }), ...recordingFindings(call, now, covers)];
  // A ghost seat never joins and sends nothing by definition, so its person did arrive: the ghost note says all there is to say.
  const ghosts = new Set(found.filter((finding) => finding.kind === "ghost_seat").map((finding) => finding.participant));
  const findings = ranked(
    found.filter((finding) => finding.kind !== "never_arrived" || !ghosts.has(finding.participant)),
    (finding) => recoveredAfter(call, seats, finding),
  );
  const gaps = gapsOf(call, sourceGaps, unjoined.length);
  const unmutes = unmutesOf(call);
  return { episodeId, outcome: outcomeOf(findings, gaps), plane: mediaPlane(call), capacity: capacityOf(call, seats), unmutes, unmuteSummary: unmuteLines(unmutes, thresholds), verdict: verdictLine(findings, gaps, call), findings, gaps, stats, seats, timeline: timelines(call, findings), unjoined };
}

/**
 * Whether the person a finding names got back in after it ended: one of their seats' clients went live, or the node saw one of their
 * sessions connect, after the finding's end.
 */
function recoveredAfter(call, seats, finding) {
  const person = seats.find((seat) => seat.hash === finding.participant);
  const hashes = new Set([finding.participant, ...seats.filter((seat) => person && personKey(seat) === personKey(person)).map((seat) => seat.hash)]);
  return call.rows.some((row) => row.time > finding.to && hashes.has(row.participant) && ((row.event === "sfu.ice.state" && attr(row, "state") === "connected") || (row.event === "sdk.telemetry" && attr(row, "type") === "state_changed" && attr(row, "state") === "live")));
}

/** 3 when a bad call was found, 2 when something that could hide one is missing, else 0. */
export function strictCode({ findings, gaps }) {
  if (findings.some((finding) => !finding.benign)) return 3;
  return gaps.some((gap) => gap.blocks) ? 2 : 0;
}

/**
 * The command line, read strictly: exactly one Episode id, `--fixture <file>` and `--strict`, each at most once. Anything else is a
 * usage error, so `call --tenant <uuid> <episode>` never diagnoses the tenant id as if it were an Episode.
 * @returns {{ episodeId: string, fixture: string | undefined, strict: boolean } | string} the parsed line, or why it is wrong
 */
export function parseCall(argv) {
  const ids = [];
  let fixture;
  let strict = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--strict" && !strict) strict = true;
    else if (arg === "--fixture" && fixture === undefined && argv[index + 1] !== undefined && !argv[index + 1].startsWith("--")) fixture = argv[(index += 1)];
    else if (!arg.startsWith("-")) ids.push(arg);
    else return `call does not take ${arg} there`;
  }
  if (ids.length !== 1 || !EPISODE_ID.test(ids[0])) return ids.length > 1 ? `call takes one Episode id, not ${ids.length}` : "call takes an Episode id";
  return { episodeId: ids[0], fixture, strict };
}

export async function main(argv, env = process.env) {
  const started = Date.now();
  const parsed = parseCall(argv);
  if (typeof parsed === "string") {
    console.error(`${parsed}\n${USAGE}`);
    return 64;
  }
  const { episodeId, fixture, strict } = parsed;
  const source =
    fixture !== undefined
      ? { rows: JSON.parse(await readFile(fixture, "utf8")).map((row) => normalizeRow(row)), gaps: [], logs: { from_ms: -Infinity, to_ms: Infinity } }
      : await readSources({ episodeId, env, databaseDays: thresholds.database_window_days, axiomDays: thresholds.axiom_retention_days });
  const result = diagnoseRows(episodeId, source.rows, source.gaps, { read: source.logs });
  console.log(render({ ...result, elapsedMs: Date.now() - started }));
  return strict ? strictCode(result) : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // exitCode, not exit(): exit() drops whatever stdout has not flushed yet, which cuts the report short behind a pipe (op run is one).
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error.message);
      process.exitCode = 1;
    },
  );
}
