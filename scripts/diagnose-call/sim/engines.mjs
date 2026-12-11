/**
 * Runs one simulated Episode through every engine, each fed the way its real reader feeds it, and reads each answer back in one
 * shape: `{ outcome, findings: [{ kind, level, who }], gaps, code }`.
 *
 * - `call`: the scenario's log rows and its Postgres state as database.mjs selects it, through `diagnoseRows`, the code
 *   `diagnose call --fixture` runs. Every row of every scenario in the world is offered, the way the real reader also reaches rows
 *   of other Episodes through shared ids, so the join decides what belongs.
 * - `live`: `diagnose --live --tenant --episode --json` through `run` with stores that answer from the scenario.
 * - `sweep`: `diagnose sweep --live --json` through `run` with stores whose Axiom answers are sweep-eval.mjs over the same rows.
 *
 * `kind` is the canonical fault name. The engines name the same fault differently today (`join_failed` in the sweep is
 * `failed_join` in a call), so each engine's names are mapped once here.
 */
import { run } from "../diagnose.mjs";
import { diagnoseRows, strictCode } from "../index.mjs";
import { normalizeRow, participantHash } from "../rows.mjs";
import { dedupe } from "../sources.mjs";
import { withMediaLoads } from "../live/sweep-read.mjs";
import { evalMedia, evalReports, evalTelemetry } from "./sweep-eval.mjs";

/** Each engine's names for a fault, mapped to the canonical name. A name not listed is canonical already. */
export const ALIASES = {
  call: {},
  sweep: { join_failed: "failed_join", media_start_failed: "failed_join", media_recovery_exhausted: "connection_lost", audio_receive_stuck: "audio_stuck", media_projection_mismatch: "projection_mismatch", chat_upload_failed: "chat_send_failed" },
  live: {
    "join.sync_unreachable": "failed_join",
    "audio.not_heard": "audio_not_heard",
    "recording.not_ready": "recording_failed",
    "transcript.not_ready": "transcript_failed",
    "end.time_limit": "time_limit",
    "end.wrong_screen": "wrong_end_screen",
    "admission.unresolved": "admission_unresolved",
    "board.view_jumped": "board_view_jumped",
  },
};

const canonical = (engine, kind) => ALIASES[engine][kind] ?? kind;
const iso = (ms) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

/** When a scenario is judged: well after it ended, so late uploads and the arrival grace have passed. */
export const judgedAt = (built) => (built.ended ?? built.start + 600_000) + 30 * 60_000;

/** The Postgres state of one scenario as database.mjs's queries return it, one JSON object per durable fact. */
export function databaseRows(built) {
  const { db, episodeId } = built;
  const short = (id) => id.slice(0, 8);
  return [
    { _rowId: `db:episodes:${short(episodeId)}`, _time: db.episode.created_at, event: "db.episode", episode_id: episodeId, status: db.episode.status, started_at: db.episode.started_at, ended_at: db.episode.ended_at, end_reason: db.episode.end_reason },
    ...db.seats.map((seat) => ({
      _rowId: `db:participants:${seat.participant.slice(-8)}`,
      _time: seat.joined_at ?? seat.created_at,
      event: "db.participant",
      episode_id: episodeId,
      participant_id: seat.participant,
      role: seat.role,
      status: seat.left_at ? "left" : seat.joined_at ? "joined" : "created",
      generation: seat.generation,
      joined_at: seat.joined_at,
      left_at: seat.left_at,
      last_left_reason: seat.reason,
      connection_id: seat.left_at ? null : seat.connection,
      admission: null,
    })),
    ...db.sessions.map((one) => ({
      _rowId: `db:media_session:${one.connection}`,
      _time: one.ended_at,
      event: "db.media_session",
      episode_id: episodeId,
      participant_id: one.seat.participant,
      generation: one.seat.generation,
      connection_id: one.connection,
      cause: one.cause,
      outcome: one.outcome,
      connected: one.connected,
      lifetime_ms: one.lifetime_ms,
      connect_ms: one.connect_ms,
      disconnects: one.disconnects,
      outage_ms: one.outage_ms,
    })),
    ...db.journeys.map((one, index) => ({ _rowId: `db:journey:${short(episodeId)}${index}`, _time: one.occurred_at, event: "db.journey_event", episode_id: episodeId, journey_name: one.name, participant_id_hash: one.seat.hash, ...one.fields })),
    ...db.recordings.map((one) => ({ _rowId: `db:recording:${short(one.id)}`, _time: one.created_at, event: "db.recording", episode_id: episodeId, status: one.status, failure_code: one.failure_code })),
  ];
}

/** Who a finding names, as the scenario's person: by Participant hash, raw id or display name. */
function personOf(world, text) {
  for (const built of world) {
    for (const seat of built.db.seats) {
      if (text === seat.hash || text === seat.participant || text === seat.name || text?.includes(`"${seat.name}"`) || text?.includes(seat.hash.slice(0, 8)) || text?.includes(seat.participant.slice(0, 8))) return seat.person;
    }
  }
  return text ?? null;
}

/**
 * `diagnose call` over the scenario. A non-benign finding is broken; a benign one is a note. With no bad finding the outcome is
 * `clean` when no gap blocks and `unknown` when one does.
 * @param {object} built the scenario
 * @param {{ others?: object[], rows?: (rows: object[]) => object[], sourceGaps?: object[] }} [options] `rows` transforms the normalized rows
 */
export function runCall(built, { others = [], rows: transform = (rows) => rows, sourceGaps = [] } = {}) {
  const world = [built, ...others];
  // The reader's own dedupe runs before the rules, as it does after readSources reads every source.
  const raw = dedupe(world.flatMap((one) => [...one.logs.map((row) => normalizeRow(structuredClone(row))), ...databaseRows(one).map((row) => normalizeRow(row, "db"))]));
  const result = diagnoseRows(built.episodeId, transform(raw), sourceGaps);
  // A call names an autoplay block an audio_stuck whose cause is the browser's refusal; the sweep names it on its own.
  const kindOf = (finding) => (finding.kind === "audio_stuck" && finding.cause.includes("NotAllowedError") ? "autoplay_blocked" : canonical("call", finding.kind));
  const findings = result.findings.map((finding) => ({ kind: kindOf(finding), level: finding.benign ? "note" : "broken", who: personOf(world, finding.participant), stage: finding.stage, side: finding.side, raw: finding }));
  const bad = findings.some((finding) => finding.level === "broken");
  const blocking = result.gaps.filter((gap) => gap.blocks);
  return { engine: "call", outcome: bad ? "broken" : blocking.length > 0 ? "unknown" : "clean", findings, gaps: result.gaps, code: strictCode(result), verdict: result.verdict, result };
}

/** Stores that answer `--live` and `sweep` from simulated scenarios. */
export function simStores(world, { logs = world.flatMap((one) => one.logs) } = {}) {
  const byEpisode = new Map(world.map((one) => [one.episodeId, one]));
  return {
    async declaration({ tenant, episode }) {
      const built = byEpisode.get(episode);
      if (!built || built.tenant !== tenant) return null;
      const { db } = built;
      return {
        episode: { id: db.episode.id, tenant: db.episode.tenant, space: db.episode.space, created_at: db.episode.created_at, started_at: db.episode.started_at, ended_at: db.episode.ended_at, end_reason: db.episode.end_reason },
        tenant: db.tenant,
        seats: db.seats.map((seat) => ({
          participant: seat.participant,
          name: seat.name,
          role: seat.role,
          capabilities: seat.capabilities,
          generation: seat.generation,
          connection: seat.left_at ? null : seat.connection,
          created_at: seat.created_at,
          joined_at: seat.joined_at,
          left_at: seat.left_at,
          account: null,
          metadata: seat.metadata,
          identity: seat.identity,
        })),
      };
    },
    async ledger({ episode }) {
      return byEpisode.get(episode)?.ledger ?? { unavailable: "no ledger for this Episode" };
    },
    async rows(episode, window) {
      return logs.filter((row) => row.attributes?.episode_id === episode && Date.parse(row._time) >= window.from_ms && Date.parse(row._time) <= window.to_ms).map((row) => structuredClone(row));
    },
    async recording() {
      return null;
    },
    async recordingRows() {
      return [];
    },
    async sweep(window) {
      const episodes = world
        .filter((one) => (window.tenant === null || one.tenant === window.tenant) && Date.parse(one.db.episode.created_at) < window.to_ms && (one.ended ?? Infinity) >= window.from_ms)
        .map(({ db }) => ({
          id: db.episode.id,
          tenant: db.episode.tenant,
          tenant_name: db.tenant.name,
          space: db.episode.space,
          created_at: db.episode.created_at,
          ended_at: db.episode.ended_at,
          end_reason: db.episode.end_reason,
          seats: db.seats.map((seat) => ({ participant: seat.participant, name: seat.name, role: seat.role, metadata: seat.metadata, identity: seat.identity.id, account: null, created_at: seat.created_at, joined_at: seat.joined_at, left_at: seat.left_at, left_reason: seat.reason })),
          recordings: db.recordings.map((one) => ({ id: one.id, status: one.status, failure_code: one.failure_code, render_mode: one.render_mode, pipeline_state: one.pipeline_state, jobs: one.jobs })),
        }));
      return { episodes, reports: evalReports(logs, window), telemetry: withMediaLoads(evalTelemetry(logs, window), evalMedia(logs, window)) };
    },
  };
}

/** `diagnose --live --tenant --episode --json` over the scenario. */
export async function runLive(built, { others = [], now = judgedAt(built), stores } = {}) {
  const world = [built, ...others];
  const answer = await run(["--live", "--tenant", built.tenant, "--episode", built.episodeId, "--json"], { stores: stores ?? simStores(world), now });
  if (answer.code !== 0) return { engine: "live", outcome: "error", findings: [], gaps: [], code: answer.code, err: answer.err };
  const view = JSON.parse(answer.out);
  const findings = liveFindings(view).map((finding) => ({ kind: canonical("live", finding.code), level: finding.outcome, who: personOf(world, finding.who), raw: finding }));
  return { engine: "live", outcome: view.head?.outcome ?? "unknown", findings, gaps: view.head?.coverage?.missing ?? [], code: answer.code, view };
}

/** Every finding a live view names, wherever the view nests them. */
function liveFindings(view) {
  const found = [];
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (node === null || typeof node !== "object") return;
    if (typeof node.code === "string" && typeof node.outcome === "string" && node.code.includes(".")) found.push({ code: node.code, outcome: node.outcome, who: node.party?.name ?? node.participant ?? node.person?.name ?? node.who ?? null });
    for (const value of Object.values(node)) visit(value);
  };
  visit(view);
  return [...new Map(found.map((finding) => [`${finding.code}|${finding.outcome}|${finding.who}`, finding])).values()];
}

/** `diagnose sweep --live --json` over a window that holds the scenario. */
export async function runSweep(built, { others = [], now = judgedAt(built), from = built.start - 5 * 60_000, to = now, tenant = null, stores } = {}) {
  const world = [built, ...others];
  const argv = ["--live", "--from", iso(from), "--to", iso(to), "--json", ...(tenant ? ["--tenant", tenant] : [])];
  const answer = await run(["sweep", ...argv], { stores: stores ?? simStores(world), now });
  if (answer.code !== 0) return { engine: "sweep", outcome: "error", findings: [], gaps: [], code: answer.code, err: answer.err };
  const sweep = JSON.parse(answer.out);
  const episode = sweep.episodes.find((one) => one.id === built.episodeId);
  if (!episode) return { engine: "sweep", outcome: "missing", findings: [], gaps: [], code: answer.code, sweep };
  const findings = episode.findings.map((finding) => ({ kind: canonical("sweep", finding.code), level: finding.level, who: personOf(world, finding.who), raw: finding }));
  return { engine: "sweep", outcome: episode.outcome, findings, gaps: episode.gaps ?? [], code: answer.code, sweep, episode };
}

/** Every engine over one scenario. */
export async function runAll(built, options = {}) {
  return { call: runCall(built, options), live: await runLive(built, options), sweep: await runSweep(built, options) };
}

export { participantHash };
