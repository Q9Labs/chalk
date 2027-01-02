-- name: ListRoutableSFUWindowNodes :many
select id, control_address, phase, region, standing
from sfu_window_nodes
where application_id = $1 and deleted_at is null and phase in ('serving', 'draining', 'deleting') and control_address is not null
order by created_at, id;

-- name: IsSFUWindowNodeGone :one
select exists (
    select 1 from sfu_window_nodes where id = $1 and application_id = $2 and deleted_at is not null
) as gone;

-- name: ListSFUWindowNodes :many
select *
from sfu_window_nodes
where application_id = $1 and deleted_at is null
order by created_at, id;

-- name: ReserveSFUWindowNode :execrows
-- Standing and demand nodes have caps of their own, so a full demand fleet never blocks a standing replacement.
insert into sfu_window_nodes (id, application_id, provider_firewall_id, region, standing)
select sqlc.arg(id), sqlc.arg(application_id), sqlc.arg(provider_firewall_id), sqlc.narg(region), sqlc.arg(standing)
where (select count(*) from sfu_window_nodes
       where application_id = sqlc.arg(application_id) and deleted_at is null
         and standing = sqlc.arg(standing)) < sqlc.arg(max_nodes)::bigint;

-- name: SetSFUWindowNodePhase :execrows
update sfu_window_nodes
set provider_id = sqlc.narg(provider_id),
    control_address = sqlc.narg(control_address),
    phase = sqlc.arg(next_phase),
    empty_since = sqlc.narg(empty_since),
    empty_incarnation = sqlc.narg(empty_incarnation),
    deleted_at = case when sqlc.arg(next_phase) = 'deleted' then clock_timestamp() end
where id = sqlc.arg(id) and phase = sqlc.arg(from_phase);

-- name: IsSFUWindowNodeUnbound :one
-- A node stays bound while an Episode on it is live, and after it ends while a capture of one of its Episodes holds a
-- lease: the colocated worker on the node is still sealing and uploading the last bundle, which deleting the Droplet
-- would lose. A lease only lives while its worker heartbeats, so a dead capture stops holding the node once it lapses.
select (not exists (
    select 1 from episodes
    where status in ('active', 'ending')
      and config_snapshot -> 'media_plane_binding' ->> 'provider' = sqlc.arg(provider)::text
      and config_snapshot -> 'media_plane_binding' ->> 'node' = sqlc.arg(node_id)::text
) and not exists (
    select 1 from recording_jobs job
    join episodes on episodes.id = job.episode_id
    where job.kind = 'capture' and job.state = 'leased' and job.lease_expires_at > clock_timestamp()
      and episodes.config_snapshot -> 'media_plane_binding' ->> 'provider' = sqlc.arg(provider)::text
      and episodes.config_snapshot -> 'media_plane_binding' ->> 'node' = sqlc.arg(node_id)::text
))::boolean as unbound;

-- name: ReadSFUWindowNodeSeconds :one
-- The node time of demand nodes only: standing nodes are a fixed cost the operator chose, not demand to budget.
select coalesce(sum(extract(epoch from
    least(coalesce(deleted_at, sqlc.arg(observed_at)::timestamptz), sqlc.arg(observed_at)::timestamptz)
    - greatest(created_at, sqlc.arg(since)::timestamptz)
)), 0)::bigint as node_seconds
from sfu_window_nodes
where application_id = sqlc.arg(application_id) and not standing
  and created_at <= sqlc.arg(observed_at)::timestamptz
  and (deleted_at is null or deleted_at > sqlc.arg(since)::timestamptz);

-- name: ListSFULiveDemand :many
select episode.tenant_id, episode.space_id, episode.started_at,
    coalesce(episode.config_snapshot -> 'media_plane_binding' ->> 'node', '')::text as node,
    coalesce(episode.config_snapshot -> 'media_plane_binding' ->> 'node_incarnation', '')::text as node_incarnation,
    (select count(*) from participants participant
     where participant.tenant_id = episode.tenant_id and participant.space_id = episode.space_id
       and participant.episode_id = episode.id
       and participant.status in ('joining', 'active', 'leaving'))::integer as participants,
    coalesce((episode.config_snapshot -> 'media_plane_binding' ->> 'expected_participants')::integer, 0)::integer as expected
from episodes episode
where episode.status in ('active', 'ending')
  and episode.config_snapshot -> 'media_plane_binding' ->> 'provider' = sqlc.arg(provider)::text
  and episode.config_snapshot -> 'media_plane_binding' ->> 'adapter_fingerprint' = sqlc.arg(fingerprint)::text;

-- name: ForgetSFUWindowIntent :execrows
delete from sfu_window_nodes
where id = $1 and phase = 'starting' and provider_id is null;

-- name: ReadSFUPlacementBookedSize :one
-- The booked headcount of a new Episode starting now in the Space, taken from the uncancelled
-- booking whose lookahead window has opened and which has not ended, the one starting nearest now
-- when several overlap. Zero when the Space has none, so placement uses its unbooked default.
select coalesce((
    select jsonb_array_length(booking.expected_participants)
    from scheduled_episodes booking
    where booking.tenant_id = sqlc.arg(tenant_id) and booking.space_id = sqlc.arg(space_id)
      and booking.cancelled_at is null
      and booking.starts_at <= sqlc.arg(observed_at)::timestamptz + make_interval(secs => sqlc.arg(lookahead_seconds)::double precision)
      and booking.expected_ends_at > sqlc.arg(observed_at)::timestamptz
    order by abs(extract(epoch from booking.starts_at - sqlc.arg(observed_at)::timestamptz)), booking.id
    limit 1
), 0)::integer as booked;

-- name: ListSFUPendingDemand :many
-- Episodes refused for room in the last two minutes whose Space has no live Episode yet, with their Space, expected
-- size and the region nearest the caller (empty: the home region).
select pending.tenant_id, pending.space_id, pending.expected_size, pending.region
from sfu_pending_demand pending
where pending.last_seen_at > sqlc.arg(observed_at)::timestamptz - interval '2 minutes'
  and not exists (
    select 1 from episodes episode
    where episode.tenant_id = pending.tenant_id and episode.space_id = pending.space_id
      and episode.status in ('active', 'ending'))
order by pending.first_waiting_at;

-- name: RecordSFUPendingDemand :exec
-- One row per Space: a refused Episode keeps its first wait and refreshes its size, region and last sighting. Rows
-- past their window are dropped in the same statement, so the table holds only Spaces that waited recently.
with expired as (
    delete from sfu_pending_demand
    where last_seen_at < clock_timestamp() - interval '10 minutes'
      and (tenant_id, space_id) <> (sqlc.arg(tenant_id), sqlc.arg(space_id))
)
insert into sfu_pending_demand (tenant_id, space_id, expected_size, region, first_waiting_at, last_seen_at)
values (sqlc.arg(tenant_id), sqlc.arg(space_id), sqlc.arg(expected_size), sqlc.arg(region), clock_timestamp(), clock_timestamp())
on conflict (tenant_id, space_id) do update
set expected_size = excluded.expected_size, region = excluded.region, last_seen_at = excluded.last_seen_at;

-- name: RecordSFUWindowGrowth :exec
-- One row per application: the controller's last pass and whether a call with no room now gets some soon.
insert into sfu_window_controller_state (application_id, observed_at, can_grow)
values (sqlc.arg(application_id), sqlc.arg(observed_at), sqlc.arg(can_grow))
on conflict (application_id) do update set observed_at = excluded.observed_at, can_grow = excluded.can_grow;

-- name: ReadSFUWindowGrowth :one
-- Whether a call with no room now gets some soon, by the controller's last pass, and when the newest window node
-- still starting was created. A controller that has not reported since fresh_after says nothing.
select coalesce((
    select state.can_grow from sfu_window_controller_state state
    where state.application_id = sqlc.arg(application_id) and state.observed_at > sqlc.arg(fresh_after)::timestamptz
), false)::boolean as can_grow,
(
    select max(node.created_at) from sfu_window_nodes node
    where node.application_id = sqlc.arg(application_id) and node.deleted_at is null and node.phase = 'starting'
)::timestamptz as newest_start;

-- name: RevokeSFUWindowCaptureWorker :exec
-- A deleted window node's capture worker may never claim again, although its certificate has days left. This is
-- apps/api/db/operator/revoke-colocated-capture-worker.sql, by node alone: a window node's ID is unique, and the
-- controller revokes even after its capture settings were removed and it no longer knows the environment.
update recording_colocated_capture_workers
set state = 'revoked', revoked_at = coalesce(revoked_at, now()), ready = false, admission_open = false, ready_capacity = 0, updated_at = now()
where sfu_node = sqlc.arg(sfu_node);
