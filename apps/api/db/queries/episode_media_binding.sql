-- name: LockTenantMediaPolicyForEpisode :one
select default_media_plane, default_media_plane_approved, media_plane_provider_config
from tenants
where id = $1
for share;

-- name: NotifySFUWindowDemand :exec
-- Delivered at commit, so the SFU window controller re-plans as soon as the new Episode is visible.
select pg_notify(sqlc.arg(channel)::text, '');
