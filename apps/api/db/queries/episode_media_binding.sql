-- name: LockTenantMediaPolicyForEpisode :one
select default_media_plane, default_media_plane_approved, media_plane_provider_config
from tenants
where id = $1
for share;

-- name: NotifySFUWindowDemand :exec
-- Delivered at commit, so the SFU window controller re-plans as soon as the new Episode is visible.
select pg_notify(sqlc.arg(channel)::text, '');

-- name: RecordEpisodeFirstJoinPlacement :exec
-- Marks a server-created Episode's placement as provisional, settled by its first device join.
insert into episode_first_join_placements (episode_id, tenant_id, booked)
values (sqlc.arg(episode_id), sqlc.arg(tenant_id), sqlc.arg(booked));
