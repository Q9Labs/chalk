// @ts-check
/**
 * The live stores behind `diagnose --live`: Postgres for the declaration, the telemetry ledger (through `telemetry-watermarks`) for
 * client watermarks, Postgres again (through `recording-evidence`) for a Recording's jobs, and Axiom for rows and server watermarks.
 * Every read is read-only. world.mjs turns what they return into a World.
 *
 * Environment: CHALK_DATABASE_URL (read-only), AXIOM_TOKEN, AXIOM_ORG_ID (personal tokens), CHALK_LOG_DATASET. The registry's
 * datasets (lifecycle, requests, media-stats, infra, logs) all land in the environment's one log dataset today, so that is the one
 * read. CHALK_LOG_FILE replaces Axiom with a file of JSON log lines, the way a local stack or a test writes them. Values never go on
 * a command line: psql reads PG* variables and the Go commands read their environment.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { axiom, axiomTable, quote } from "../axiom.mjs";
import { connectionEnv, readDatabase } from "../database.mjs";
import { diagnoseRows } from "../index.mjs";
import { RELEASE_QUERY, isRelease } from "../releases.mjs";
import { normalizeRow } from "../rows.mjs";
import { DEFAULT_TRACE_DATASET, dedupe } from "../sources.mjs";
import { SWEEP_GAPS, fileSweep, readSpan, socketQuery, sweepQueries } from "./sweep-read.mjs";
import { liveWorld, recordingWorld } from "./world.mjs";

/** @typedef {import("./world.mjs").DbEpisode} DbEpisode */
/** @typedef {import("./world.mjs").Ledger} Ledger */
/** @typedef {import("./world.mjs").RecordingEvidence} RecordingEvidence */
/** @typedef {{ tenant: string, episode: string }} EpisodeTarget */
/** @typedef {{ tenant: string, recording: string }} RecordingTarget */
/** @typedef {EpisodeTarget | RecordingTarget} Target */
/**
 * @typedef {{
 *   declaration(target: EpisodeTarget): Promise<DbEpisode | null>,
 *   database(target: EpisodeTarget): Promise<{ rows: Record<string, any>[], gaps: { source: string, blocks: boolean, what: string }[] }>,
 *   ledger(target: EpisodeTarget): Promise<Ledger>,
 *   rows(episode: string, window: { from_ms: number, to_ms: number }): Promise<Readonly<Record<string, any>>[]>,
 *   recording(target: RecordingTarget): Promise<RecordingEvidence | null>,
 *   recordingRows(recording: string, window: { from_ms: number, to_ms: number }): Promise<Readonly<Record<string, any>>[]>,
 *   sweep(window: import("./sweep-read.mjs").SweepWindow): Promise<import("./sweep-read.mjs").SweepRead>,
 *   releases(window: { from_ms: number, to_ms: number }): Promise<Readonly<Record<string, any>>[]>,
 * }} Stores
 */

const run = promisify(execFile);
const API_DIR = fileURLToPath(new URL("../../../apps/api", import.meta.url));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** A store the command needs is missing or refused the read. */
export class StoreError extends Error {}

/**
 * Opens the World of one Episode, or of one Recording's jobs.
 * @param {Target} target
 * @param {Stores} stores
 * @param {{ now?: number }} options
 */
export async function openLive(target, stores, { now = Date.now() }) {
  for (const [name, id] of Object.entries(target)) if (!UUID.test(id)) throw new StoreError(`--live needs --${name} <uuid>, got ${JSON.stringify(id.slice(0, 40))}`);
  if ("recording" in target) {
    const evidence = await stores.recording(target);
    if (evidence === null) throw new StoreError(`no Recording ${target.recording} in tenant ${target.tenant}`);
    const from_ms = Math.min(now, ...evidence.items.map((item) => item.declaration.window.from_ms));
    return recordingWorld({ evidence, rows: await stores.recordingRows(target.recording, { from_ms, to_ms: now }), asof_ms: now });
  }
  const db = await stores.declaration(target);
  if (db === null) throw new StoreError(`no Episode ${target.episode} in tenant ${target.tenant}`);
  // Query by ingest time through now, so late uploads can fill seqs. The
  // proof rules select witnesses by their event intervals, including clock error.
  const window = { from_ms: Date.parse(db.episode.created_at), to_ms: now };
  const [ledger, rows, database] = await Promise.all([stores.ledger(target), stores.rows(target.episode, window), stores.database(target)]);
  // The same engine `diagnose call` and `diagnose sweep` run, over the same Postgres and log rows, so the three cannot disagree.
  const engine = diagnoseRows(target.episode, dedupe([...database.rows.map((row) => normalizeRow(row, "db")), ...rows.map((row) => normalizeRow(row))]), database.gaps, { now });
  return { ...liveWorld({ db, ledger, rows, asof_ms: now }), engine };
}

const AXIOM_DEADLINE_MS = 60_000;
/** Parts of one read asked for at once: a busy evening is over a hundred answers, and one after another they take minutes. */
const AXIOM_AT_ONCE = 6;
/** A window whose rows do not fit one answer is read in this many parts. */
const PARTS = 8;

/**
 * What went wrong on the way to Axiom: a timeout says so, and anything else names its error and network code. Fetch can echo a
 * rejected header value in its message, so the token is cut out before anything is printed.
 * @param {any} error
 * @param {string} token
 */
function axiomFailure(error, token) {
  if (error?.name === "TimeoutError") return `no answer within ${AXIOM_DEADLINE_MS / 1000} s; ask again or narrow the window`;
  const message = String(error?.message ?? error)
    .replaceAll(token, "[token]")
    .slice(0, 160);
  return [error?.name, error?.cause?.code, message].filter(Boolean).join(": ");
}

/**
 * A fixed message for a failed psql run. psql's stderr names the database user, host and port when it cannot connect, so it is never
 * printed, the way telemetry-watermarks redacts the same failure. psql exits 2 when the connection fails (authentication included)
 * and 3 when the query fails under ON_ERROR_STOP.
 * @param {{ code?: unknown }} error
 * @param {string} [read] which read failed
 */
export function psqlFailure(error, read = "declaration") {
  if (error.code === "ENOENT") return "psql is not installed";
  if (error.code === 2) return `connect to the ${read} database failed`;
  if (error.code === 3) return `the ${read} query failed`;
  return `psql failed (exit ${String(error.code)})`;
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {typeof fetch} [fetchImpl]
 * @returns {Stores}
 */
export function realStores(env, fetchImpl = fetch) {
  const need = (/** @type {string} */ name) => {
    const value = env[name];
    if (!value) throw new StoreError(`--live needs ${name}`);
    return value;
  };
  const databaseUrl = () => need("CHALK_DATABASE_URL");
  const once = (/** @type {string} */ apl, /** @type {{ from_ms: number, to_ms: number }} */ window, read = axiom, dataset = need("CHALK_LOG_DATASET")) =>
    read({ token: need("AXIOM_TOKEN"), org: env.AXIOM_ORG_ID, dataset, apl, start: window.from_ms, end: window.to_ms, signal: AbortSignal.timeout(AXIOM_DEADLINE_MS) }, fetchImpl);
  // Axiom answers a sound query with a passing 5xx now and then, so a 5xx is asked once more before it fails the read.
  const ask = (/** @type {string} */ apl, /** @type {{ from_ms: number, to_ms: number }} */ window, read = axiom, dataset = need("CHALK_LOG_DATASET")) =>
    once(apl, window, read, dataset)
      .catch((error) => (/^Axiom answered HTTP 5\d\d\b/u.test(String(error?.message)) ? once(apl, window, read, dataset) : Promise.reject(error)))
      .catch((error) => {
        if (error instanceof StoreError) throw error;
        const status = error instanceof Error ? /^Axiom answered HTTP (\d{3})\b/u.exec(error.message)?.[1] : null;
        const partial = error instanceof Error && error.message === "Axiom returned a partial result";
        throw new StoreError(status ? `Axiom refused the read (HTTP ${status})` : partial ? "Axiom returned a partial result; ask again or narrow the window" : `Axiom log read failed (${axiomFailure(error, need("AXIOM_TOKEN"))})`);
      });
  return {
    async declaration({ tenant, episode }) {
      const { stdout } = await run("psql", ["-X", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-c", declarationSql(tenant, episode)], { env: connectionEnv(databaseUrl(), env), maxBuffer: 16 << 20 }).catch((error) => {
        throw new StoreError(`Postgres refused the declaration read: ${psqlFailure(error)}`);
      });
      const parsed = JSON.parse(stdout.trim());
      return parsed.episode === null ? null : parsed;
    },
    async database({ episode }) {
      return readDatabase({ url: databaseUrl(), episodeId: episode, signal: AbortSignal.timeout(60_000), env }).catch((error) => {
        throw new StoreError(`Postgres refused the Episode read: ${psqlFailure(error, "Episode")}`);
      });
    },
    async ledger({ tenant, episode }) {
      try {
        const { stdout } = await run("go", ["-C", API_DIR, "run", "./cmd/telemetry-watermarks", "--tenant", tenant, "--episode", episode], { env: { ...env, CHALK_DATABASE_URL: databaseUrl() }, maxBuffer: 64 << 20 });
        return JSON.parse(stdout);
      } catch (error) {
        // An unreadable ledger leaves every seat's client source not read, which keeps those seats unchecked; it never reads as complete.
        const stderr = String(/** @type {{ stderr?: string }} */ (error).stderr ?? /** @type {Error} */ (error).message).trim();
        const lines = stderr.split("\n");
        return { unavailable: lines.findLast((line) => line.startsWith("telemetry-watermarks:")) ?? lines.at(-1) ?? "telemetry-watermarks failed" };
      }
    },
    async rows(episode, window) {
      if (env.CHALK_LOG_FILE) return fileRows(env.CHALK_LOG_FILE, "episode_id", episode);
      return readAll((part) => ask(`where ['attributes.episode_id'] == ${quote(episode)}`, part), window);
    },
    async recording({ tenant, recording }) {
      try {
        const { stdout } = await run("go", ["-C", API_DIR, "run", "./cmd/recording-evidence", "--tenant", tenant, "--recording", recording], { env: { ...env, CHALK_DATABASE_URL: databaseUrl() }, maxBuffer: 64 << 20 });
        return JSON.parse(stdout);
      } catch (error) {
        const stderr = String(/** @type {{ stderr?: string }} */ (error).stderr ?? "");
        if (stderr.includes("recording not found")) return null;
        throw new StoreError(`Postgres refused the recording read: ${stderr.split("\n").findLast((line) => line.startsWith("recording-evidence:")) ?? "recording-evidence failed"}`);
      }
    },
    async recordingRows(recording, window) {
      if (env.CHALK_LOG_FILE) return fileRows(env.CHALK_LOG_FILE, "recording_id", recording);
      return readAll((part) => ask(`where ['attributes.recording_id'] == ${quote(recording)}`, part), window);
    },
    async sweep(window) {
      if (env.CHALK_LOG_FILE) return fileSweep(await fileLines(env.CHALK_LOG_FILE), window);
      const db = await readDatabase({ url: databaseUrl(), window, signal: AbortSignal.timeout(120_000), env }).catch((error) => {
        throw new StoreError(`Postgres refused the sweep read: ${psqlFailure(error, "sweep")}`);
      });
      const read = readSpan(window, db.rows);
      const gaps = [...SWEEP_GAPS, ...db.gaps];
      // The spans only add detail, so a token that cannot read them leaves a gap and not a failed sweep.
      const sockets = readAll((part) => ask(socketQuery(window), part, axiomTable, env.CHALK_TRACE_DATASET || DEFAULT_TRACE_DATASET), read).catch((error) => {
        gaps.push({ source: "sync", blocks: false, what: `Sync's spans could not be read (${error.message}), so no network path is known` });
        return [];
      });
      const logs = await Promise.all([...sweepQueries(window, db.rows).map((apl) => readAll((part) => ask(apl, part, axiomTable), read)), sockets]);
      return { db: db.rows, logs: logs.flat(), read, gaps };
    },
    async releases(window) {
      if (env.CHALK_LOG_FILE) return (await fileLines(env.CHALK_LOG_FILE)).filter((row) => isRelease(normalizeRow(row)) && Date.parse(row._time) >= window.from_ms && Date.parse(row._time) <= window.to_ms);
      return readAll((part) => ask(RELEASE_QUERY, part), window);
    },
  };
}

/**
 * The rows of a JSON-lines log file that name one id, for a local stack or a test in place of Axiom.
 * @param {string} path
 * @param {string} field
 * @param {string} id
 * @returns {Promise<Record<string, any>[]>}
 */
async function fileRows(path, field, id) {
  return (await fileLines(path)).filter((row) => (row.attributes ?? row)[field] === id);
}

/** Every row of a JSON-lines file. @param {string} path @returns {Promise<Record<string, any>[]>} */
async function fileLines(path) {
  const text = await readFile(path, "utf8").catch(() => {
    throw new StoreError(`CHALK_LOG_FILE ${path} cannot be read`);
  });
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

/**
 * Reads every row of a window. Axiom caps one answer, so a capped window is split into PARTS until each part fits, AXIOM_AT_ONCE of
 * them read side by side. The last parts split go first, so a slice that never fits fails the read after a few rounds instead of
 * splitting every other part too. Rows on a shared boundary are kept once by their row id.
 * @param {(window: { from_ms: number, to_ms: number }) => Promise<{ rows: Record<string, any>[], truncated: boolean }>} query
 * @param {{ from_ms: number, to_ms: number }} window
 * @returns {Promise<Record<string, any>[]>}
 */
async function readAll(query, window) {
  const pending = [window];
  const kept = new Map();
  while (pending.length > 0) {
    const answers = await Promise.all(pending.splice(-AXIOM_AT_ONCE).map(async (part) => ({ part, ...(await query(part)) })));
    for (const { part, rows, truncated } of answers) {
      if (truncated) pending.push(...partsOf(part));
      else for (const row of rows) kept.set(row._rowId ?? `#${kept.size}`, row);
    }
  }
  return [...kept.values()];
}

/** @param {{ from_ms: number, to_ms: number }} window */
function partsOf({ from_ms, to_ms }) {
  if (to_ms - from_ms <= 1) throw new StoreError(`more rows than Axiom returns in one answer within 1 ms at ${new Date(from_ms).toISOString()}`);
  const edges = [...new Set(Array.from({ length: PARTS + 1 }, (_, part) => from_ms + Math.floor(((to_ms - from_ms) * part) / PARTS)))];
  return edges.slice(1).map((edge, index) => ({ from_ms: edges[index], to_ms: edge }));
}

/**
 * The Episode, its tenant and its seats as one JSON object, or `{"episode": null}` when the tenant holds no such Episode.
 * @param {string} tenant
 * @param {string} episode
 */
function declarationSql(tenant, episode) {
  return `with ep as (select * from episodes where id = ${quote(episode)}::uuid and tenant_id = ${quote(tenant)}::uuid)
select json_build_object(
  'episode', (select json_build_object('id', ep.id, 'tenant', ep.tenant_id, 'space', ep.space_id, 'created_at', ep.created_at, 'started_at', ep.started_at, 'ended_at', ep.ended_at, 'end_reason', ep.end_reason) from ep),
  'tenant', (select json_build_object('id', t.id, 'name', t.name) from tenants t join ep on ep.tenant_id = t.id),
  'seats', coalesce((select json_agg(json_build_object(
      'participant', p.id, 'name', p.name, 'role', p.role, 'capabilities', p.capabilities, 'generation', p.generation, 'connection', p.media_connection_id,
      'created_at', p.created_at, 'joined_at', p.joined_at, 'left_at', p.left_at, 'account', p.account_id, 'metadata', p.metadata,
      'identity', case when i.id is null then null else json_build_object('id', i.id, 'kind', i.kind, 'name', i.display_name) end
    ) order by p.created_at, p.id)
    from ep join participants p on p.episode_id = ep.id and p.tenant_id = ep.tenant_id
    left join identities i on i.id = p.identity_id and i.tenant_id = p.tenant_id), '[]'::json))`;
}
