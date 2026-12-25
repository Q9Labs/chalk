-- name: GetRecordingFleetDemand :one
with held as materialized (
    select recording_id from recording_captures_held_colocated(sqlc.arg(colocated_grace_seconds)::integer) as captures(recording_id)
), reservation_demand as (
    select
        count(*) filter (where starts_at is not null and starts_at > sqlc.arg(observed_at)::timestamptz)::integer as scheduled_prewarms,
        count(*) filter (where starts_at is null or starts_at <= sqlc.arg(observed_at)::timestamptz)::integer as held_starts,
        count(*)::integer as episode_count,
        coalesce(sum(participant_count), 0)::bigint as participant_count,
        coalesce(sum(input_bitrate_bps), 0)::bigint as input_bitrate_bps,
        max(updated_at) as reservation_revision
    from recording_reservations
    where state = 'reserved'
      and ends_at > sqlc.arg(observed_at)::timestamptz
      and coalesce(starts_at, created_at) <= sqlc.arg(observed_at)::timestamptz + interval '5 minutes'
      and not (sqlc.arg(role)::text = 'capture' and recording_id in (select held.recording_id from held))
),
job_demand as (
    select
        count(*) filter (where state in ('pending', 'retryable_failure'))::integer as queued_jobs,
        count(*) filter (where state = 'leased' and lease_expires_at > clock_timestamp())::integer as leased_jobs,
        max(updated_at) as job_revision
    from recording_jobs
    -- Transcription preparation runs inside the API and never asks the fleet for a node.
    where kind = sqlc.arg(role)
      and state in ('pending', 'retryable_failure', 'leased')
      and (
          sqlc.arg(role)::text <> 'capture'
          or state = 'leased'
          or available_at <= sqlc.arg(observed_at)::timestamptz
      )
      -- Past its reservation a capture that waits for a retry can only be finished, so it asks for no node before the stop.
      and (kind <> 'capture' or state = 'leased' or exists (
          select 1 from recording_pipelines pipeline
          join recording_reservations reservation on reservation.id = pipeline.reservation_id
          where pipeline.recording_id = recording_jobs.recording_id
            and (pipeline.stop_requested_at is not null or reservation.ends_at > sqlc.arg(observed_at)::timestamptz)))
      and not (kind = 'capture' and recording_id in (select held.recording_id from held))
),
preparation_demand as (
    select count(*)::integer as count, max(preparation.updated_at) as revision
    from recording_preparations preparation
    join spaces on spaces.tenant_id = preparation.tenant_id and spaces.id = preparation.space_id
    where sqlc.arg(role)::text = 'capture' and preparation.state = 'scheduled'
      and preparation.starts_at <= sqlc.arg(observed_at)::timestamptz + interval '5 minutes'
      and preparation.starts_at > sqlc.arg(observed_at)::timestamptz - interval '5 minutes'
      and spaces.archived_at is null and spaces.recording_policy <> 'disabled'
      and (sqlc.arg(own_capture)::boolean and not exists (
        select 1 from episodes episode
        where episode.tenant_id = spaces.tenant_id and episode.space_id = spaces.id and episode.status = 'active'
          and episode.config_snapshot->'media_plane_binding'->>'provider' is distinct from 'chalk_sfu'))
      and not (sqlc.arg(colocated_grace_seconds)::integer > 0 and exists (
          select 1 from recording_colocated_capture_workers colocated
          where recording_colocated_worker_healthy(colocated.sfu_node)))
),
facts as (
    select
        case when sqlc.arg(role)::text = 'capture' then reservation_demand.scheduled_prewarms else 0 end::integer as scheduled_prewarms,
        case when sqlc.arg(role)::text = 'capture' then reservation_demand.held_starts else 0 end::integer as held_starts,
        job_demand.queued_jobs,
        job_demand.leased_jobs,
		greatest(reservation_demand.episode_count, job_demand.queued_jobs + job_demand.leased_jobs)::integer as slot_demand,
		greatest(
		    ((reservation_demand.participant_count + 39) / 40)::integer,
		    ((reservation_demand.input_bitrate_bps + 15999999) / 16000000)::integer
		)::integer as physical_node_floor,
        case
            when sqlc.arg(role)::text = 'capture' then greatest(
                reservation_demand.episode_count,
                ((reservation_demand.participant_count + 39) / 40)::integer,
                ((reservation_demand.input_bitrate_bps + 15999999) / 16000000)::integer,
                job_demand.queued_jobs + job_demand.leased_jobs
            )
            else job_demand.queued_jobs + job_demand.leased_jobs
        end::integer as base_nodes,
        greatest(reservation_demand.reservation_revision, job_demand.job_revision) as revised_at
    from reservation_demand, job_demand
), target as (
    select facts.*, least(preparation_demand.count, greatest(0, sqlc.arg(recording_cap)::integer - base_nodes))::integer as prepared_nodes,
        greatest(facts.revised_at, preparation_demand.revision) as target_revision
    from facts cross join preparation_demand
)
select
    concat(sqlc.arg(role)::text, ':', coalesce(extract(epoch from target_revision)::bigint, 0), ':', scheduled_prewarms, ':', held_starts, ':', queued_jobs, ':', leased_jobs, ':', prepared_nodes)::text as revision,
    (base_nodes + prepared_nodes)::integer as desired_nodes,
    (scheduled_prewarms + prepared_nodes)::integer as scheduled_prewarms,
    held_starts,
    queued_jobs,
	(slot_demand + prepared_nodes)::integer as slot_demand,
	physical_node_floor,
    sqlc.arg(observed_at)::timestamptz as observed_at
from target;

-- name: ReserveRecordingFleetBootstrap :one
insert into recording_fleet_nodes (
    environment, role, provider_id, node_name, region, release_id,
    image_digest, boot_generation, inventory_digest, state
) values (
    sqlc.arg(environment), sqlc.arg(role), sqlc.arg(provider_id), sqlc.arg(node_name),
    sqlc.arg(region), sqlc.arg(release_id), sqlc.arg(image_digest),
    sqlc.arg(boot_generation), sqlc.arg(inventory_digest), 'requested'
)
on conflict (environment, role, provider_id) do update
set updated_at = recording_fleet_nodes.updated_at
where recording_fleet_nodes.node_name = excluded.node_name
  and recording_fleet_nodes.region = excluded.region
  and recording_fleet_nodes.release_id = excluded.release_id
  and recording_fleet_nodes.image_digest = excluded.image_digest
  and recording_fleet_nodes.boot_generation = excluded.boot_generation
  and recording_fleet_nodes.inventory_digest = excluded.inventory_digest
  and recording_fleet_nodes.state <> 'revoked'
returning *;

-- name: ActivateRecordingFleetBootstrap :one
update recording_fleet_nodes
set worker_id = sqlc.arg(worker_id), state = 'active', updated_at = now()
where environment = sqlc.arg(environment)
  and role = sqlc.arg(role)
  and provider_id = sqlc.arg(provider_id)
  and node_name = sqlc.arg(node_name)
  and region = sqlc.arg(region)
  and release_id = sqlc.arg(release_id)
  and image_digest = sqlc.arg(image_digest)
  and boot_generation = sqlc.arg(boot_generation)
  and inventory_digest = sqlc.arg(inventory_digest)
  and (state = 'requested' or (state = 'active' and worker_id = sqlc.arg(worker_id)))
returning *;

-- name: AbandonRecordingFleetBootstrap :one
insert into recording_fleet_nodes (
    environment, role, provider_id, node_name, region, release_id,
    image_digest, boot_generation, inventory_digest, state, revoked_at
) values (
    sqlc.arg(environment), sqlc.arg(role), sqlc.arg(provider_id), sqlc.arg(node_name),
    sqlc.arg(region), sqlc.arg(release_id), sqlc.arg(image_digest),
    sqlc.arg(boot_generation), sqlc.arg(inventory_digest), 'revoked', sqlc.arg(revoked_at)
)
on conflict (environment, role, provider_id) do update
set state = 'revoked', ready = false, admission_open = false,
    ready_capacity = 0,
    revoked_at = coalesce(recording_fleet_nodes.revoked_at, excluded.revoked_at),
    updated_at = now()
where recording_fleet_nodes.node_name = excluded.node_name
  and recording_fleet_nodes.region = excluded.region
  and recording_fleet_nodes.release_id = excluded.release_id
  and recording_fleet_nodes.image_digest = excluded.image_digest
  and recording_fleet_nodes.boot_generation = excluded.boot_generation
  and recording_fleet_nodes.inventory_digest = excluded.inventory_digest
  -- An issued identity must use close-admission, a later lease read, and revoke.
  and recording_fleet_nodes.state in ('requested', 'revoked')
returning provider_id;

-- name: ListRecordingFleetNodeObservations :many
-- Revoked identities are kept forever (thousands of rows), so the list leaves them out unless they still hold a
-- live lease. The controller observes any revoked node it still manages one identity at a time. Live leases are
-- few: count them once, and look a revoked node up by its lease owner (an array, so the lease owner index serves it)
-- instead of reading every revoked node.
with active_leases as (
    select job.lease_owner, job.kind, count(*)::integer as leases
    from recording_jobs job
    where job.state = 'leased'
      and job.lease_expires_at > clock_timestamp()
      and (job.kind = sqlc.arg(role) or (sqlc.arg(role)::text = 'render' and job.kind = 'transcription'))
    group by job.lease_owner, job.kind
)
select
    node.provider_id,
    node.worker_id,
    node.role,
    node.boot_generation,
    node.ready,
    node.admission_open,
    node.ready_capacity,
    coalesce((
        select sum(active_leases.leases)
        from active_leases
        where active_leases.lease_owner = node.worker_id::text
    ), 0)::integer as active_leases,
    -- Creation only anchors age for registered workers that never reported readiness.
    coalesce(node.observed_at, node.created_at) as observed_at,
    (node.state = 'revoked') as identity_revoked
from recording_fleet_nodes node
where node.environment = sqlc.arg(environment)
  and node.role = sqlc.arg(role)
  and node.worker_id is not null
  and (
      node.state in ('active', 'draining')
      or (node.state = 'revoked' and node.worker_id::text = any(array(select active_leases.lease_owner from active_leases)))
  )
order by node.provider_id;

-- name: ObserveRecordingFleetIdentityLeases :one
-- Count by the fenced journal worker, not by a fleet-row join: a lost row
-- must not hide live work. Refuse any conflicting provider or worker binding.
select (
    select count(*) from recording_jobs job
    where job.lease_owner = sqlc.arg(worker_id)::uuid::text
      and (job.kind = sqlc.arg(role) or (sqlc.arg(role) = 'render' and job.kind = 'transcription'))
      and job.state = 'leased' and job.lease_expires_at > clock_timestamp()
)::integer as active_leases,
not exists (
    select 1 from recording_fleet_nodes node
    where node.environment = sqlc.arg(environment) and node.provider_id = sqlc.arg(provider_id)
) as identity_absent,
exists (
    select 1 from recording_fleet_nodes node
    where node.environment = sqlc.arg(environment) and node.provider_id = sqlc.arg(provider_id) and node.state = 'revoked'
) as identity_revoked
where not exists (
    select 1 from recording_fleet_nodes node
    where ((node.environment = sqlc.arg(environment) and node.provider_id = sqlc.arg(provider_id))
        or node.worker_id = sqlc.arg(worker_id))
      and not coalesce((node.environment = sqlc.arg(environment) and node.role = sqlc.arg(role)
        and node.provider_id = sqlc.arg(provider_id) and node.worker_id = sqlc.arg(worker_id)
        and node.boot_generation = sqlc.arg(boot_generation) and node.state in ('active', 'draining', 'revoked')), false)
);

-- name: CloseRecordingFleetNodeAdmission :one
update recording_fleet_nodes
set state = 'draining', ready = false, admission_open = false,
    ready_capacity = 0, updated_at = now()
where environment = sqlc.arg(environment)
  and role = sqlc.arg(role)
  and provider_id = sqlc.arg(provider_id)
  and worker_id = sqlc.arg(worker_id)
  and boot_generation = sqlc.arg(boot_generation)
  and state in ('active', 'draining')
returning provider_id;

-- name: RevokeRecordingFleetNode :one
-- A lost row still needs a durable fence against bootstrap replay. Metadata
-- unavailable after row loss uses explicit tombstone placeholders; it can never
-- authorize a worker or be activated as a bootstrap reservation.
insert into recording_fleet_nodes (
    environment, role, provider_id, worker_id, boot_generation, state, revoked_at,
    node_name, region, release_id, image_digest, inventory_digest
) values (
    sqlc.arg(environment), sqlc.arg(role), sqlc.arg(provider_id), sqlc.arg(worker_id),
    sqlc.arg(boot_generation), 'revoked', sqlc.arg(revoked_at),
    sqlc.arg(provider_id), 'unknown', 'revoked-identity',
    'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    '0000000000000000000000000000000000000000000000000000000000000000'
)
on conflict (environment, provider_id) do update
set state = 'revoked', ready = false, admission_open = false, ready_capacity = 0,
    revoked_at = coalesce(recording_fleet_nodes.revoked_at, excluded.revoked_at), updated_at = now()
where recording_fleet_nodes.role = excluded.role
  and recording_fleet_nodes.worker_id = excluded.worker_id
  and recording_fleet_nodes.boot_generation = excluded.boot_generation
  and recording_fleet_nodes.state in ('active', 'draining', 'revoked')
returning provider_id;

-- name: RecordRecordingFleetWorkerObservation :one
update recording_fleet_nodes
set ready = case when state = 'active' then sqlc.arg(ready) else false end,
    admission_open = case when state = 'active' then sqlc.arg(admission_open) else false end,
    ready_capacity = case when state = 'active' then sqlc.arg(ready_capacity) else 0 end,
    resources_latest = coalesce(sqlc.narg(resources_latest)::jsonb, resources_latest),
    peak_rss_bytes = greatest(peak_rss_bytes, coalesce(sqlc.narg(peak_rss_bytes)::bigint, 0)),
    -- The database receipt time is authoritative for claim liveness. Worker
    -- wall-clock skew must not make a fresh report look stale or future-dated.
    observed_at = clock_timestamp(), updated_at = now()
where environment = sqlc.arg(environment)
  and role = sqlc.arg(role)
  and worker_id = sqlc.arg(worker_id)
  and state in ('active', 'draining')
returning provider_id, worker_id, role, boot_generation, ready, admission_open,
    ready_capacity, observed_at, node_name,
    (select id from recording_jobs where lease_owner = recording_fleet_nodes.worker_id::text and state = 'leased' and lease_expires_at > now() limit 1) as current_job_id;

-- name: AuthorizeRecordingFleetWorker :one
-- The colocated switch gates new claims only (the claim queries below). A worker that is not
-- revoked keeps heartbeating and committing the leases it already holds. A process that names itself must be the one
-- that is registered; one of an earlier release names none.
select (exists (
    select 1 from recording_fleet_nodes node
    where node.environment = sqlc.arg(environment)
      and node.role = sqlc.arg(role)
      and node.worker_id = sqlc.arg(worker_id)
      and node.state in ('active', 'draining')
) or exists (
    select 1 from recording_colocated_capture_workers colocated
    where colocated.environment = sqlc.arg(environment)
      and sqlc.arg(role)::text = 'capture'
      and colocated.worker_id = sqlc.arg(worker_id)
      and colocated.state = 'active'
      and (sqlc.narg(process_id)::uuid is null or colocated.process_id = sqlc.narg(process_id))
))::boolean as authorized;

-- name: AuthorizeRecordingFleetWorkerClaim :one
with worker as (
    select node.state, node.ready, node.admission_open, node.ready_capacity, node.observed_at
    from recording_fleet_nodes node
    where node.environment = sqlc.arg(environment)
      and node.role = sqlc.arg(role)
      and node.worker_id = sqlc.arg(worker_id)
      and node.state in ('active', 'draining')
    union all
    -- A colocated worker claims only while the switch is on; switched off it sees admission closed.
    select colocated.state, colocated.ready and sqlc.arg(colocated_enabled)::boolean,
        colocated.admission_open and sqlc.arg(colocated_enabled)::boolean, colocated.ready_capacity, colocated.observed_at
    from recording_colocated_capture_workers colocated
    where colocated.environment = sqlc.arg(environment)
      and sqlc.arg(role)::text = 'capture'
      and colocated.worker_id = sqlc.arg(worker_id)
      and colocated.state = 'active'
      and (sqlc.narg(process_id)::uuid is null or colocated.process_id = sqlc.narg(process_id))
)
select exists (
    select 1 from worker
    where state = 'active'
      and ready
      and admission_open
      and ready_capacity > 0
      and observed_at > clock_timestamp() - interval '2 minutes'
      and observed_at <= clock_timestamp()
) as authorized,
exists (
    select 1 from worker where state = 'draining' or not admission_open
) as admission_closed;

-- name: RecordingFleetWorkerRevoked :one
-- Only a binding marked revoked is permanent. A worker with no active row may be waiting for its
-- bootstrap to activate, or for fresh readiness, and must keep retrying.
select (exists (
    select 1 from recording_fleet_nodes node
    where node.environment = sqlc.arg(environment)
      and node.role = sqlc.arg(role)
      and node.worker_id = sqlc.arg(worker_id)
      and node.state = 'revoked'
) or exists (
    select 1 from recording_colocated_capture_workers colocated
    where colocated.environment = sqlc.arg(environment)
      and sqlc.arg(role)::text = 'capture'
      and colocated.worker_id = sqlc.arg(worker_id)
      and colocated.state = 'revoked'
))::boolean as revoked;

-- name: LockRecordingFleetWorkerClaim :one
-- No row means the worker has no registration. A colocated worker is authorized to claim only
-- while the switch is on. Each registration is locked in its own CTE, since FOR SHARE cannot
-- apply to a UNION.
with fleet as (
    select (role = sqlc.arg(role) and state = 'active' and ready and admission_open
        and ready_capacity > 0 and observed_at > clock_timestamp() - interval '2 minutes'
        and observed_at <= clock_timestamp()) as authorized
    from recording_fleet_nodes
    where worker_id::text = sqlc.arg(lease_owner)::text
    for share
), colocated as (
    select (sqlc.arg(role)::text = 'capture' and sqlc.arg(colocated_enabled)::boolean and state = 'active' and ready and admission_open
        and ready_capacity > 0 and observed_at > clock_timestamp() - interval '2 minutes'
        and observed_at <= clock_timestamp()
        and (sqlc.narg(process_id)::uuid is null or process_id = sqlc.narg(process_id))) as authorized
    from recording_colocated_capture_workers
    where worker_id::text = sqlc.arg(lease_owner)::text
    for share
)
select coalesce(registration.authorized, false)::boolean as authorized
from (select authorized from fleet union all select authorized from colocated) registration
limit 1;

-- name: PublishRecordingFleetPool :one
insert into recording_pool_health (
    role, admission_open, ready_capacity, reason, observed_at, demand_revision
) values (
    sqlc.arg(role), sqlc.arg(admission_open), sqlc.arg(ready_capacity),
    sqlc.arg(reason), sqlc.arg(observed_at), sqlc.arg(demand_revision)
)
on conflict (role) do update set
    admission_open = excluded.admission_open,
    ready_capacity = excluded.ready_capacity,
    reason = excluded.reason,
    observed_at = excluded.observed_at,
    demand_revision = excluded.demand_revision,
    updated_at = now()
where recording_pool_health.observed_at <= excluded.observed_at
returning role;

-- name: EnsureRecordingColocatedCaptureWorker :exec
-- The API registers the capture worker beside each Chalk SFU node from its node list. A revoked or
-- existing row is never reactivated or rewritten here. These rows live apart from
-- recording_fleet_nodes, which earlier releases read as the DigitalOcean fleet.
insert into recording_colocated_capture_workers (environment, sfu_node, worker_id)
values (sqlc.arg(environment), sqlc.arg(sfu_node), sqlc.arg(worker_id))
on conflict do nothing;

-- name: RecordRecordingColocatedWorkerObservation :one
update recording_colocated_capture_workers
set ready = sqlc.arg(ready), admission_open = sqlc.arg(admission_open), ready_capacity = sqlc.arg(ready_capacity),
    resources_latest = coalesce(sqlc.narg(resources_latest)::jsonb, resources_latest),
    peak_rss_bytes = greatest(peak_rss_bytes, coalesce(sqlc.narg(peak_rss_bytes)::bigint, 0)),
    observed_at = clock_timestamp(), updated_at = now()
where environment = sqlc.arg(environment)
  and sqlc.arg(role)::text = 'capture'
  and worker_id = sqlc.arg(worker_id)
  and state = 'active'
  and (sqlc.narg(process_id)::uuid is null or process_id = sqlc.narg(process_id))
returning ('sfu:' || sfu_node)::text as provider_id, worker_id, 'capture'::text as role, 1::bigint as boot_generation,
    ready, admission_open, ready_capacity, observed_at, sfu_node as node_name,
    (select id from recording_jobs where lease_owner = recording_colocated_capture_workers.worker_id::text and state = 'leased' and lease_expires_at > now() limit 1) as current_job_id;
