import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { quote } from "./axiom.mjs";

const run = promisify(execFile);

/**
 * psql reads the connection from PG* variables, so the URL, which holds the password, is never an argument that
 * `ps` shows. Only the settings the URL names are passed on, and the transaction is read-only.
 *
 * libpq has no default roots to verify a server against: `sslmode=verify-full` with no `sslrootcert` looks for
 * ~/.postgresql/root.crt and fails without it. So verify-full uses the system's roots unless the URL or the caller names a
 * file, or that default file exists. libpq refuses `sslrootcert=system` with any weaker mode (verify-ca and require included), so those are left alone.
 */
export function connectionEnv(url, base = process.env) {
  const parsed = new URL(url);
  const inherited = Object.fromEntries(Object.entries(base).filter(([name]) => INHERITED.has(name) || name.startsWith("PG")));
  const settings = { sslmode: "PGSSLMODE", sslrootcert: "PGSSLROOTCERT", connect_timeout: "PGCONNECT_TIMEOUT" };
  const named = Object.entries(settings).flatMap(([name, variable]) => (parsed.searchParams.get(name) ? [[variable, parsed.searchParams.get(name)]] : []));
  const env = {
    ...inherited,
    PGHOST: parsed.hostname,
    PGPORT: parsed.port || "5432",
    PGUSER: decodeURIComponent(parsed.username),
    PGPASSWORD: decodeURIComponent(parsed.password),
    PGDATABASE: parsed.pathname.slice(1),
    PGOPTIONS: "-c default_transaction_read_only=on -c statement_timeout=20000",
    ...Object.fromEntries(named),
  };
  return needsSystemRoots(env, base.HOME ?? homedir()) ? { ...env, PGSSLROOTCERT: "system" } : env;
}

/** verify-full with no root file named and no ~/.postgresql/root.crt for libpq to fall back on. @param {Record<string, string | undefined>} env @param {string} home */
const needsSystemRoots = (env, home) => env.PGSSLMODE === "verify-full" && !env.PGSSLROOTCERT && !existsSync(join(home, ".postgresql", "root.crt"));

const INHERITED = new Set(["PATH", "HOME", "LANG"]);

/** An Episode may last seven days (calllength.go's maximum), so one opened up to this long before a window can still be open in it. */
const LOOKBACK_MS = 8 * 86_400_000;
const at = (/** @type {number} */ ms) => `${quote(new Date(ms).toISOString())}::timestamptz`;

/**
 * The Episodes a read covers: one Episode by id (`episodeId`, made after `since`), or every Episode open at some point of a window
 * (`window`), of one Tenant or all but some, or the Episodes a sweep's log rows named that the window did not hold (`ids`). One shape
 * for all, so `diagnose call` and `diagnose sweep` read the same rows.
 * @param {{ episodeId: string, since: number } | { window: { from_ms: number, to_ms: number, tenant: string | null, exclude?: string[] } } | { ids: string[] }} scope
 */
function episodesWhere(scope) {
  if ("episodeId" in scope) return `id = ${quote(scope.episodeId)}::uuid and created_at >= ${at(scope.since)}`;
  if ("ids" in scope) return `id in (${scope.ids.map((id) => `${quote(id)}::uuid`).join(", ")})`;
  const { from_ms, to_ms, tenant, exclude = [] } = scope.window;
  const tenants = [...(tenant === null ? [] : [`tenant_id = ${quote(tenant)}::uuid`]), ...(exclude.length === 0 ? [] : [`tenant_id not in (${exclude.map((id) => `${quote(id)}::uuid`).join(", ")})`])];
  return [`created_at < ${at(to_ms)}`, `created_at >= ${at(from_ms - LOOKBACK_MS)}`, `coalesce(ended_at, now()) >= ${at(from_ms)}`, ...tenants].join(" and ");
}

/** The Episodes the queries read, and the helper that writes one durable row as the JSON object the other sources use. */
function scoped(scope) {
  const ep = `ep as (select * from episodes where ${episodesWhere(scope)})`;
  const row = (id, time, event, fields, from) => `select jsonb_build_object('_rowId', ${id}, '_time', ${time}, 'event', '${event}', 'episode_id', ep.id${fields ? `, ${fields}` : ""}) from ${from}`;
  return { ep, row, join: (branches) => `with ${ep}\n${branches.join("\nunion all ")}` };
}

/**
 * Every durable fact about one Episode, one JSON object per line: the Episode and its Participants (`left_at`,
 * `last_left_reason`), presence leases, the participant lifecycle ledger (`participant.connection_expired`), SFU retirement
 * debts, Sync media pauses and stops, media refreshes and recordings. `since` is the read window: an Episode older than it is not read.
 */
function episodeSql(scope) {
  const { row, join } = scoped(scope);
  return join([
    row(
      "'db:episodes:' || left(ep.id::text, 8)",
      "ep.created_at",
      "db.episode",
      "'tenant_id', ep.tenant_id, 'tenant_name', (select t.name from tenants t where t.id = ep.tenant_id), 'space_id', ep.space_id, 'status', ep.status, 'started_at', ep.started_at, 'ended_at', ep.ended_at, 'end_reason', ep.end_reason, 'media_plane_provider', ep.config_snapshot->'media_plane_binding'->>'provider', 'media_plane_selected_by', ep.config_snapshot->'media_plane_binding'->>'selected_by', 'media_plane_node', ep.config_snapshot->'media_plane_binding'->>'node', 'placement_reason', ep.config_snapshot->'media_plane_binding'->>'placement_reason', 'expected_participants', ep.config_snapshot->'media_plane_binding'->>'expected_participants'",
      "ep",
    ),
    row(
      "'db:participants:' || left(p.id::text, 8)",
      "coalesce(p.joined_at, p.created_at)",
      "db.participant",
      "'participant_id', p.id, 'name', p.name, 'metadata', p.metadata, 'identity_id', p.identity_id, 'identity_kind', (select i.kind from identities i where i.id = p.identity_id and i.tenant_id = p.tenant_id), 'account_id', p.account_id, 'created_at', p.created_at, 'first_joined_at', p.first_joined_at, 'role', p.role, 'status', p.status, 'generation', p.generation, 'joined_at', p.joined_at, 'left_at', p.left_at, 'last_left_reason', p.last_left_reason, 'connection_id', p.media_connection_id, 'admission', (select a.status from sync_admission_requests a where a.tenant_id = p.tenant_id and a.episode_id = p.episode_id and a.participant_id = p.id)",
      "ep join participants p on p.episode_id = ep.id",
    ),
    row("'db:presence_lease:' || left(l.participant_id::text, 8)", "l.expires_at", "db.presence_lease", "'participant_id', l.participant_id, 'generation', l.generation", "ep join participant_presence_leases l on l.episode_id = ep.id"),
    row(
      "'db:journey:' || left(j.event_id::text, 8)",
      "j.occurred_at",
      "db.journey_event",
      "'journey_name', j.name, 'journey_id', j.journey_id::text, 'trace_id', j.trace_id, 'participant_id_hash', j.attributes->>'participant_id_hash', 'expiry_path', j.attributes->>'expiry_path', 'last_seen_age_ms', j.attributes->>'last_seen_age_ms'",
      "ep join observability_journey_events j on j.attributes->>'episode_id' = ep.id::text",
    ),
    row("'db:sfu_debt:' || d.node || ':' || d.generation", "d.created_at", "db.sfu_retirement_debt", "'node', d.node, 'generation', d.generation, 'attempts', d.attempts", "ep join sfu_retirement_debts d on d.episode_id = ep.id"),
    row("'db:media_pause:' || left(m.participant_id::text, 8) || ':' || m.source", "m.created_at", "db.sync_media_pause", "'participant_id', m.participant_id, 'source', m.source", "ep join sync_media_pauses m on m.episode_id = ep.id"),
    row("'db:media_stop:' || left(m.participant_id::text, 8) || ':' || m.source", "m.created_at", "db.sync_media_stop", "'participant_id', m.participant_id, 'source', m.source, 'revision', m.revision", "ep join sync_media_stops m on m.episode_id = ep.id"),
    row("'db:media_refresh:' || left(r.participant_id::text, 8) || ':' || left(r.connection_id, 8)", "r.created_at", "db.media_refresh", "'participant_id', r.participant_id, 'connection_id', r.connection_id", "ep join participant_media_refreshes r on r.episode_id = ep.id"),
    row(
      "'db:recording:' || left(r.id::text, 8)",
      "r.created_at",
      "db.recording",
      "'recording_id', r.id, 'status', r.status, 'failure_code', r.failure_code, 'render_mode', (select t.recording_render_mode from tenants t where t.id = r.tenant_id), 'pipeline_state', (select rp.state from recording_pipelines rp where rp.recording_id = r.id), 'jobs', (select json_agg(json_build_object('kind', j.kind, 'state', j.state, 'error_code', j.error_code, 'attempt_count', j.attempt_count) order by j.created_at) from recording_jobs j where j.recording_id = r.id)",
      "ep join recordings r on r.episode_id = ep.id and r.tenant_id = ep.tenant_id",
    ),
  ]);
}

/**
 * How each media session of the Episode ended, from `participant_media_sessions`: one durable row per session with the same outcome fields
 * the node logs on `sfu.session.closed`. Axiom keeps 30 days and this table keeps the Episode's life, so it answers for an older call.
 */
function sessionsSql(scope) {
  const { row, join } = scoped(scope);
  return join([
    row(
      "'db:media_session:' || s.connection_id",
      "s.ended_at",
      "db.media_session",
      "'participant_id', s.participant_id, 'generation', s.generation, 'connection_id', s.connection_id, 'cause', s.cause, 'outcome', s.outcome, 'connected', s.connected, 'lifetime_ms', s.lifetime_ms, 'connect_ms', s.connect_ms, 'disconnects', s.disconnects, 'outage_ms', s.outage_ms",
      "ep join participant_media_sessions s on s.episode_id = ep.id",
    ),
  ]);
}

/**
 * The changes to a media plane setting made while the Episode lasted, from `media_plane_changes`: its Space's, its Tenant's, and the global kill switch.
 * An Episode keeps the plane it was bound to, so a change in this window tells what later Episodes got, and what to suspect for a call that switched plane.
 */
function planesSql(scope) {
  const { row, join } = scoped(scope);
  return join([
    row(
      "'db:media_plane_change:' || c.id",
      "c.changed_at",
      "db.media_plane_change",
      "'scope', c.scope, 'old_plane', c.old_plane, 'new_plane', c.new_plane, 'actor', c.actor, 'reason', c.reason, 'trace_id', c.trace_id",
      "ep join media_plane_changes c on c.changed_at >= ep.created_at and c.changed_at <= coalesce(ep.ended_at, now()) and (c.scope = 'kill_switch' or (c.scope = 'tenant' and c.tenant_id = ep.tenant_id) or (c.scope = 'space' and c.space_id = ep.space_id))",
    ),
  ]);
}

async function query(url, sql, signal, env = process.env) {
  const { stdout } = await run("psql", ["-X", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-c", sql], { signal, env: connectionEnv(url, env), maxBuffer: 512 << 20 }).catch((error) => {
    // A failed connection's text names the database user, host and port, so only a failed query's own first line is kept.
    const said =
      error.code === 3
        ? `: ${String(error.stderr ?? "")
            .trim()
            .split("\n")[0]
            .slice(0, 200)}`
        : "";
    throw Object.assign(new Error(`psql failed (${error.code === "ENOENT" ? "psql is not installed" : error.code === 2 ? "connect to the database failed" : `exit ${String(error.code)}`})${said}`), { code: error.code });
  });
  return stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/**
 * The durable tables the Episode query does not need: they are read on their own, so a database that does not have one yet
 * (the media session and plane change tables ship with the node's outcome fields) leaves the Episode's own rows intact and names the table as a gap that does not block.
 */
async function readOptional({ url, sql, signal, env, table, why }) {
  try {
    return { rows: await query(url, sql, signal, env), gaps: [] };
  } catch (error) {
    return { rows: [], gaps: [{ source: "db", blocks: false, what: `${table} could not be read (${error.message.slice(0, 160)}), so ${why}` }] };
  }
}

/**
 * Reads the database rows of one Episode (`episodeId` made after `since`), or of every Episode open in a `window`, or says why it could not.
 * `env` is where psql is found and what it inherits (PATH, HOME, PG*).
 * @param {{ url?: string, episodeId?: string, since?: number, window?: { from_ms: number, to_ms: number, tenant: string | null, exclude?: string[] }, signal?: AbortSignal, env?: NodeJS.ProcessEnv }} options
 */
export async function readDatabase({ url, episodeId, since = 0, window, ids, signal, env = process.env }) {
  if (!url) return { rows: [], gaps: [{ source: "db", blocks: true, what: "CHALK_DATABASE_URL is not set, so the Episode, its Participants, leave reasons, leases, debts and Sync pauses were not read" }] };
  const scope = ids ? { ids } : window ? { window } : { episodeId: String(episodeId), since };
  const [rows, sessions, planes] = await Promise.all([
    query(url, episodeSql(scope), signal, env),
    readOptional({ url, sql: sessionsSql(scope), signal, env, table: "participant_media_sessions", why: "how each media session ended is known only from the node's log lines" }),
    readOptional({ url, sql: planesSql(scope), signal, env, table: "media_plane_changes", why: "changes to the media plane setting during the Episode are not known" }),
  ]);
  const found = window !== undefined || ids !== undefined || rows.some((row) => row.event === "db.episode");
  const missing = [{ source: "db", blocks: true, what: `the database has no Episode ${episodeId} inside the read window (it starts ${new Date(since).toISOString().slice(0, 10)}), so its Participants were not read` }];
  if (!found) return { rows, gaps: missing };
  return { rows: [...rows, ...sessions.rows, ...planes.rows], gaps: [...sessions.gaps, ...planes.gaps] };
}
