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
 * Stores whose `sweep` answers from these rows; `asked` collects each window it was asked for.
 * @param {readonly Record<string, any>[]} rows @param {import("./sweep-read.mjs").SweepWindow[]} [asked]
 */
export const sweepStores = (rows, asked = []) => /** @type {import("./stores.mjs").Stores} */ (
  /** @type {unknown} */ ({
    sweep: async (/** @type {any} */ window) =>
      (asked.push(window), fileSweep(rows, window)),
  })
);
