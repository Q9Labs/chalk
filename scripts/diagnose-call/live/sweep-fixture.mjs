// @ts-check
/**
 * Made-up sweep inputs for the sweep's tests: an Episode's Postgres rows as database.mjs selects them, a seat's client telemetry as
 * Axiom returns it, and stores that answer `sweep` from them through the offline reader, the way CHALK_LOG_FILE does.
 */
import { participantHash } from "../rows.mjs";
import { fileSweep } from "./sweep-read.mjs";

/**
 * @typedef {{ participant: string, name?: string | null, role?: string, metadata?: Record<string, unknown> | null, identity?: string | null, identity_kind?: string | null,
 *   account?: string | null, created_at: string, joined_at?: string | null, left_at?: string | null, left_reason?: string | null }} FixtureSeat
 * @typedef {{ id: string, status: string, failure_code?: string | null, render_mode?: string, pipeline_state?: string | null, jobs?: object[] }} FixtureRecording
 * @typedef {{ id: string, tenant: string, tenant_name?: string | null, created_at: string, ended_at?: string | null, end_reason?: string | null, seats: FixtureSeat[], recordings?: FixtureRecording[] }} FixtureEpisode
 */

let rowId = 0;

/** The Postgres rows of one Episode. @param {FixtureEpisode} episode */
export function episodeRows(episode) {
  const short = episode.id.slice(-8);
  return [
    {
      _rowId: `db:episodes:${short}`,
      _time: episode.created_at,
      event: "db.episode",
      episode_id: episode.id,
      tenant_id: episode.tenant,
      tenant_name: episode.tenant_name ?? null,
      space_id: "space",
      status: episode.ended_at ? "ended" : "active",
      ended_at: episode.ended_at ?? null,
      end_reason: episode.end_reason ?? null,
    },
    ...episode.seats.map((seat) => ({
      _rowId: `db:participants:${seat.participant.slice(-8)}`,
      _time: seat.joined_at ?? seat.created_at,
      event: "db.participant",
      episode_id: episode.id,
      participant_id: seat.participant,
      name: seat.name ?? null,
      metadata: seat.metadata ?? null,
      identity_id: seat.identity ?? null,
      identity_kind: seat.identity_kind ?? null,
      account_id: seat.account ?? null,
      created_at: seat.created_at,
      role: seat.role ?? "participant",
      joined_at: seat.joined_at ?? null,
      left_at: seat.left_at ?? null,
      last_left_reason: seat.left_reason ?? null,
    })),
    ...(episode.recordings ?? []).map((one) => ({
      _rowId: `db:recording:${one.id.slice(-8)}`,
      _time: episode.created_at,
      event: "db.recording",
      episode_id: episode.id,
      recording_id: one.id,
      status: one.status,
      failure_code: one.failure_code ?? null,
      render_mode: one.render_mode ?? "automatic",
      pipeline_state: one.pipeline_state ?? null,
      jobs: one.jobs ?? [],
    })),
  ];
}

/**
 * One client telemetry row the API logged for a seat.
 * @param {{ episode: string, tenant: string, participant: string, at: string, type: string, event?: string, [field: string]: unknown }} fields
 */
export function telemetryRow({ episode, tenant, participant, at, type, event = "sdk.telemetry", ...rest }) {
  rowId += 1;
  return {
    _time: at,
    _rowId: `fixture-${rowId}`,
    service: { name: "chalk-api" },
    attributes: { event, tenant_id: tenant, episode_id: episode, participant_id_hash: participantHash(participant), received_at: at, type, source_id: `src-${participant.slice(-4)}`, seq: rowId, event_id: `ev-${rowId}`, ...rest },
  };
}

/**
 * One row each from the API, the SFU node and Sync for an Episode, so a fixture call has every source the engine expects.
 * @param {string} episode @param {string} tenant @param {string} at
 */
export function serverRows(episode, tenant, at) {
  return ["chalk-api", "chalk-sfu", "chalk-sync"].map((service) => {
    rowId += 1;
    return { _time: at, _rowId: `fixture-${rowId}`, service: { name: service }, attributes: { event: `${service.slice("chalk-".length)}.fixture`, tenant_id: tenant, episode_id: episode } };
  });
}

/**
 * The rows of lesson number `n`: a teacher and a student on the same device, half an hour before `now`, placed in a region. Its Recording
 * failed when `failed`, and nothing else went wrong.
 * @param {number} n @param {{ now: number, tenant: string, tenant_name?: string, role?: string, os?: string, region?: string, failed: boolean }} lesson
 */
export function lessonRows(n, { now, tenant, tenant_name = "Customer", role = "member", os = "windows", region = "fra", failed }) {
  const at = (/** @type {number} */ minutes) => new Date(now - minutes * 60_000).toISOString();
  const id = (/** @type {string} */ kind) => `5e000000-0000-4000-8000-${`${kind}${n}`.padStart(12, "0")}`;
  const episode = id("f");
  const seats = ["1", "2"].map((kind) => ({ participant: id(kind), name: `Person ${kind}`, role: "collaborator", metadata: { role, principal: id(kind) }, created_at: at(28), joined_at: at(28), left_at: at(5), left_reason: "left" }));
  const stats = { type: "call_stats", window_ms: 10_000, send_bitrate_kbps: 30, recv_bitrate_kbps: 30, available_incoming_kbps: 5000, client_os: os, client_family: "chrome", country: "PK", rtt_ms: 60 };
  return [
    ...episodeRows({ id: episode, tenant, tenant_name, created_at: at(29), ended_at: at(4), end_reason: "linger_expired", seats, recordings: failed ? [{ id: id("3"), status: "failed" }] : [] }),
    ...serverRows(episode, tenant, at(25)),
    { _time: at(29), _rowId: `placed-${n}`, service: { name: "chalk-api" }, attributes: { event: "chalk_sfu.placed", tenant_id: tenant, episode_id: episode, sfu_region: region } },
    ...seats.flatMap(({ participant }) => [20, 18, 16, 14, 12].map((minutes) => telemetryRow({ episode, tenant, participant, at: at(minutes), connection_id: `conn-${participant.slice(-4)}`, elapsed_ms: (30 - minutes) * 60_000, ...stats }))),
  ];
}

/**
 * Stores whose `sweep` answers from these rows; `asked` collects each window it was asked for.
 * @param {readonly Record<string, any>[]} rows @param {import("./sweep-read.mjs").SweepWindow[]} [asked]
 */
export const sweepStores = (rows, asked = []) => /** @type {import("./stores.mjs").Stores} */ (
  /** @type {unknown} */ ({
    sweep: async (/** @type {any} */ window) =>
      (asked.push(window), fileSweep(rows, window)),
  })
);
