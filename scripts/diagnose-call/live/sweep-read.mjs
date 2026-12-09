// @ts-check
/**
 * What `diagnose sweep` reads, all read-only: Postgres for every Episode that overlaps the window (its Tenant, seats and Recordings),
 * and three Axiom queries over the window. The client failure reports come from the production connection-report alert's own query
 * text (infrastructure/observability/production-alerts/connection-reports.apl, up to where it groups for the alert), so the sweep and
 * the alert classify the same rows the same way. The second query sums each seat's telemetry: client OS, browser, country, round
 * trip from call_stats, samples over TCP (direct, or to a TURN relay over TCP or TLS; gap markers are not samples), reconnect attempts,
 * Sync socket closes that were not clean, telemetry the API refused for the seat, and how its join went (failed Sync connects, dial
 * timeouts, the code it gave up with, when it went live or left, when its page was last hidden, media HTTP errors). The third sums each page load's media stats (mediaApl). sweep.mjs turns the answers into findings.
 *
 * The join counts (failed Sync connects and their close codes, dial timeouts, the failure code) take only rows the client sent while
 * its state was `joining`, the same test the connection-report alert uses for a join failure, with the Sync host each failed dial went
 * to, how many socket attempts the browser made while it said it was offline (one per attempt: a timed-out dial reports twice), and its
 * network type, so a call that dropped after it went
 * live is not a failed join. A legacy row's `_time` is when the API received its upload, not when it happened, so each time is a
 * latest bound; the client's own `elapsed_ms` orders and spaces its events (media HTTP errors before going live, page hidden to leaving).
 * Each page load is its own client with its own telemetry source and its own clock, and a reload can resume the same seat, so those
 * events come as `<source_id>:<elapsed_ms>[:<status>]` and seat-story.mjs compares only times from one source. A capped list keeps
 * arbitrary rows, so `hidden_count` says whether `hiddens` holds every hide.
 *
 * A reconnect attempt is counted once. The SDK reports an ICE restart when it starts, and the same attempt again with outcome=failed
 * when it fails. It runs one attempt at a time, so a failure pairs with the start before it, and the only failure whose start can be
 * missing from the window is one that comes before every ICE restart start there: that one still counts, so a window that holds only
 * the failure still shows the attempt.
 */
import { readFileSync } from "node:fs";
import { quote } from "../axiom.mjs";

/** @typedef {{ from_ms: number, to_ms: number, tenant: string | null }} SweepWindow */
/** @typedef {string | number | null} Time an ISO time, or Axiom's epoch nanoseconds for an aggregated `_time` (see timeMs) */
/**
 * @typedef {{ participant: string, name: string | null, role: string | null, metadata: Record<string, unknown> | null, identity: string | null,
 *   account: string | null, created_at: string, joined_at: string | null, left_at: string | null, left_reason: string | null }} SweepSeat
 * @typedef {{ id: string, status: string, failure_code: string | null, render_mode?: string, pipeline_state?: string | null, jobs: { kind: string, state: string, error_code: string | null }[] | null }} SweepRecording
 * @typedef {{ id: string, tenant: string, tenant_name: string | null, space: string, created_at: string, ended_at: string | null, end_reason: string | null,
 *   seats: SweepSeat[], recordings: SweepRecording[] }} SweepEpisode
 * @typedef {{ _time: string, tenant?: string, episode_id: string, participant: string, failure: string, source?: string, receive_state?: string, play_result?: string,
 *   media_error_kind?: string, media_error_step?: string, duration_ms?: string }} SweepReport
 * @typedef {{ episode_id: string, participant: string, rows: number, os: string[], family: string[], country: string[], rtt_p50: number | null,
 *   rtt_max: number | null, last?: Time, stats: number, tcp: number, recoveries: number, abnormal_closes?: string[], abnormal_close_count?: number, rejected?: string[], rejected_count?: number,
 *   first?: Time, connect_failed?: number, dial_timeouts?: number, join_closes?: string[], sync_hosts?: string[], offline_dials?: number, networks?: string[], media_loads?: SweepMediaLoad[], failed_sources?: string[], failed_at?: Time, failed_codes?: string[], live_at?: Time, leaving_at?: Time, hidden_at?: Time,
 *   lives?: string[], leavings?: string[], hiddens?: string[], hidden_count?: number, media_http?: string[], mic_denied?: number }} SweepSeatTelemetry
 * @typedef {{ source: string, samples: number, flowing: number, answered: number, rtt: number | null }} SweepMediaLoad one page load's media stats (mediaApl)
 * @typedef {{ episodes: SweepEpisode[], reports: SweepReport[], telemetry: SweepSeatTelemetry[] }} SweepRead
 */

const ALERT = new URL("../../../infrastructure/observability/production-alerts/connection-reports.apl", import.meta.url);
/** The alert's last per-row step; everything after it groups rows for the alert message. */
const ALERT_ROW_STEP = "| where isempty(coalesce(tostring(evidence.legacy_route)";
/** An Episode may last seven days (calllength.go's maximum), so one opened up to this long before the window can still be open in it. */
const LOOKBACK_MS = 8 * 86_400_000;

/** The connection-report alert's query up to its last per-row step, without its dataset line, which the Axiom client adds. */
export function alertRowSteps(text = readFileSync(ALERT, "utf8")) {
  const lines = text.split("\n");
  const last = lines.findIndex((line) => line.startsWith(ALERT_ROW_STEP));
  if (!/^\['\$\{LOG_DATASET\}'\]$/u.test(lines[0]) || last < 0) throw new Error("connection-reports.apl changed shape; the sweep reads it up to its legacy_route step");
  return lines
    .slice(1, last + 1)
    .join("\n")
    .replace(/^\| /u, "");
}

/**
 * A time from the sweep's reads in epoch milliseconds. Postgres writes ISO text; Axiom's tabular answer gives an aggregated `_time`
 * (max, min, minif) as a float of epoch nanoseconds.
 * @param {string | number | null | undefined} time
 */
export const timeMs = (time) => (typeof time === "number" ? time / 1e6 : time ? Date.parse(time) : NaN);

/** @param {string | null} tenant */
const tenantClause = (tenant) => (tenant === null ? "" : ` and ['attributes.tenant_id'] == ${quote(tenant)}`);

/** @param {string | null} tenant */
export function reportsApl(tenant) {
  const steps = alertRowSteps().replace("where ['service.name'] == 'chalk-api'", `where ['service.name'] == 'chalk-api'${tenantClause(tenant)}`);
  return `${steps}
| extend play_result=coalesce(tostring(evidence.play_result), tostring(column_ifexists('attributes.play_result', '')))
| extend tenant=tostring(['attributes.tenant_id'])
| project _time, tenant, episode_id, participant, failure, source, receive_state, play_result, media_error_kind, media_error_step, duration_ms`;
}

/**
 * The mechanisms whose failed report always ends an attempt they started (sdks/typescript/client/src/media/ice-restart.ts). A Sync digest
 * failure is not one: the client also sends it when it refuses to recover during the cooldown, without starting anything.
 */
const REPORTS_FAILURE = ["ice_restart"];

/** A client telemetry field, from the v2 evidence body or the legacy column. @param {string} name */
const field = (name) => `coalesce(tostring(evidence.${name}), tostring(column_ifexists('attributes.${name}', '')))`;

/** The per-row steps both telemetry queries share: each seat's telemetry rows with the fields they are summed by. @param {string | null} tenant */
function telemetryRows(tenant) {
  return `where ['attributes.event'] in ('sdk.telemetry', 'sdk.telemetry.rejected')${tenantClause(tenant)}
| extend evidence=parse_json(iff(body startswith 'chalk-evidence-v2:', substring(body, 18), '{}'))
| extend episode_id=tostring(['attributes.episode_id']), participant=${field("participant_id_hash")}, type=${field("type")}
| where isnotempty(episode_id) and isnotempty(participant)
| extend os=${field("client_os")}, family=${field("client_family")}, country=${field("country")}, rtt=todouble(${field("rtt_ms")}), connection=${field("connection_type")}, relay=${field("relay_protocol")}, gap=${field("gap")},
    mechanism=${field("mechanism")}, outcome=${field("outcome")}, accepted=['attributes.event'] == 'sdk.telemetry',
    attempt=accepted and type == 'recovery_attempt' and outcome != 'failed', failed=accepted and type == 'recovery_attempt' and outcome == 'failed',
    clock=strcat(${field("source_id")}, ':', ${field("elapsed_ms")}), close_code=${field("close_code")}, code=${field("code")}, state=${field("state")}, http_status=${field("http_status")}, platform=${field("platform_state")}, device=${field("device_kind")}, permission=${field("permission_state")}, host=${field("sync_host")}, online=${field("online")}, net=strcat(${field("network_type")}, '/', ${field("effective_type")}), rejected=iff(['attributes.event'] == 'sdk.telemetry.rejected', ${field("reason")}, '')
| extend joining=accepted and state == 'joining', dial=type in ('sync_connect_failed', 'sync_dial_timeout'), sample=accepted and type == 'call_stats' and isempty(gap),
    dial_key=strcat(${field("source_id")}, ':', iff(isempty(${field("attempt")}), ${field("event_id")}, ${field("attempt")})),
    source=${field("source_id")}, flowing=todouble(${field("send_bitrate_kbps")}) > 0 or todouble(${field("recv_bitrate_kbps")}) > 0`;
}

/** @param {string | null} tenant */
export function telemetryApl(tenant) {
  return `${telemetryRows(tenant)}
| summarize rows=count(), os=make_set_if(os, isnotempty(os), 3), family=make_set_if(family, isnotempty(family), 3), country=make_set_if(country, isnotempty(country), 3),
    last=max(_time), rtt_p50=percentile(rtt, 50), rtt_max=max(rtt), stats=countif(accepted and type == 'call_stats' and isempty(gap)),
    tcp=countif(accepted and type == 'call_stats' and isempty(gap) and (connection == 'tcp' or relay in ('tcp', 'tls'))), starts=countif(attempt),
    abnormal_close_count=countif(accepted and type == 'sync_socket_close' and close_code !in ('1000', '1001')), abnormal_closes=make_list_if(close_code, accepted and type == 'sync_socket_close' and close_code !in ('1000', '1001'), 20),
    rejected_count=countif(isnotempty(rejected)), rejected=make_list_if(rejected, isnotempty(rejected), 20),
    first=min(_time), connect_failed=countif(joining and type == 'sync_connect_failed'), dial_timeouts=countif(joining and type == 'sync_dial_timeout'),
    join_closes=make_list_if(close_code, joining and type == 'sync_connect_failed' and isnotempty(close_code), 20),
    sync_hosts=make_set_if(host, joining and dial and isnotempty(host), 3), offline_dials=dcountif(dial_key, joining and dial and online == 'false'),
    failed_sources=make_set_if(source, joining and type == 'connection_failed', 20),
    networks=make_set_if(net, joining and dial and net != '/', 3),
    failed_at=minif(_time, joining and type == 'connection_failed'), failed_codes=make_set_if(code, joining and type == 'connection_failed' and isnotempty(code), 3),
    live_at=minif(_time, accepted and type == 'state_changed' and state == 'live'), lives=make_list_if(clock, accepted and type == 'state_changed' and state == 'live', 20),
    leaving_at=minif(_time, accepted and type == 'state_changed' and state == 'leaving'), leavings=make_list_if(clock, accepted and type == 'state_changed' and state == 'leaving', 20),
    hidden_at=maxif(_time, accepted and type == 'platform_changed' and platform == 'hidden'), hiddens=make_list_if(clock, accepted and type == 'platform_changed' and platform == 'hidden', 100),
    hidden_count=countif(accepted and type == 'platform_changed' and platform == 'hidden'),
    media_http=make_list_if(strcat(clock, ':', http_status), accepted and type == 'media_http_error' and isnotempty(http_status), 10),
    mic_denied=countif(accepted and type == 'device_failed' and device == 'microphone' and permission == 'denied'),
    ${REPORTS_FAILURE.map((m) => `${m}_start=minif(_time, attempt and mechanism == '${m}'), ${m}_fail=minif(_time, failed and mechanism == '${m}')`).join(", ")}
    by tenant=tostring(['attributes.tenant_id']), episode_id, participant
| extend recoveries=starts${REPORTS_FAILURE.map((m) => ` + iff(isnotnull(${m}_fail) and (isnull(${m}_start) or ${m}_fail < ${m}_start), 1, 0)`).join("")}
| project-away starts${REPORTS_FAILURE.map((m) => `, ${m}_start, ${m}_fail`).join("")}`;
}

/**
 * Each page load's media stats, summed per seat and telemetry source: samples, samples with media bytes, samples with a round trip on
 * the selected candidate pair, and the median round trip. A reload keeps the participant, so a failed join's story takes only its own
 * page load's sums; summing per source keeps a long earlier page load from crowding them out.
 * @param {string | null} tenant
 */
export function mediaApl(tenant) {
  return `${telemetryRows(tenant)}
| where sample
| summarize samples=count(), flowing=countif(flowing), answered=countif(isnotnull(rtt)), rtt=percentile(rtt, 50)
    by tenant=tostring(['attributes.tenant_id']), episode_id, participant, source`;
}

/**
 * Each seat's telemetry with its page loads' media sums.
 * @param {SweepSeatTelemetry[]} seats
 * @param {(SweepMediaLoad & { tenant?: string, episode_id: string, participant: string })[]} loads
 */
export function withMediaLoads(seats, loads) {
  const key = (/** @type {{ tenant?: string, episode_id: string, participant: string }} */ row) => `${row.tenant}|${row.episode_id}|${row.participant}`;
  const bySeat = Map.groupBy(loads, key);
  return seats.map((seat) => ({ ...seat, media_loads: (bySeat.get(key(seat)) ?? []).map(({ source, samples, flowing, answered, rtt }) => ({ source, samples, flowing, answered, rtt })) }));
}

/**
 * Every Episode that was open at some point of the window, with its Tenant, seats and Recordings, as one JSON object.
 * @param {SweepWindow} window
 */
export function sweepSql({ from_ms, to_ms, tenant }) {
  const at = (/** @type {number} */ ms) => `'${new Date(ms).toISOString()}'::timestamptz`;
  return `with ep as (select e.* from episodes e where e.created_at < ${at(to_ms)} and e.created_at >= ${at(from_ms - LOOKBACK_MS)}
    and coalesce(e.ended_at, now()) >= ${at(from_ms)}${tenant === null ? "" : ` and e.tenant_id = ${quote(tenant)}::uuid`})
select coalesce(json_agg(json_build_object(
  'id', ep.id, 'tenant', ep.tenant_id, 'tenant_name', t.name, 'space', ep.space_id, 'created_at', ep.created_at, 'ended_at', ep.ended_at, 'end_reason', ep.end_reason,
  'seats', coalesce((select json_agg(json_build_object('participant', p.id, 'name', p.name, 'role', p.role, 'metadata', p.metadata, 'identity', p.identity_id,
      'account', p.account_id, 'created_at', p.created_at, 'joined_at', coalesce(p.first_joined_at, p.joined_at), 'left_at', p.left_at, 'left_reason', p.last_left_reason)
      order by p.created_at, p.id) from participants p where p.episode_id = ep.id and p.tenant_id = ep.tenant_id), '[]'::json),
  'recordings', coalesce((select json_agg(json_build_object('id', r.id, 'status', r.status, 'failure_code', r.failure_code, 'render_mode', t.recording_render_mode,
      'pipeline_state', (select rp.state from recording_pipelines rp where rp.recording_id = r.id),
      'jobs', (select json_agg(json_build_object('kind', j.kind, 'state', j.state, 'error_code', j.error_code) order by j.created_at) from recording_jobs j where j.recording_id = r.id))
      order by r.created_at) from recordings r where r.episode_id = ep.id and r.tenant_id = ep.tenant_id), '[]'::json)
) order by ep.created_at), '[]'::json)
from ep join tenants t on t.id = ep.tenant_id`;
}
