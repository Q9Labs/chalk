-- name: GetTenant :one
select
    tenants.id::uuid as id,
    tenants.name,
    tenants.created_by_service_id,
    tenants.external_id,
    tenants.default_media_plane,
    tenants.default_media_plane_approved,
    tenants.media_plane_provider_config,
    tenants.storage_provider_config,
    tenants.cors_allowed_origins,
    tenants.logo_key,
    tenants.website,
    tenants.recording_render_mode,
    tenants.recording_chat,
    tenant_artifact_policies.transcription_ceiling,
    tenant_artifact_policies.transcription_default_mode,
    tenant_artifact_policies.transcript_language,
    tenant_artifact_policies.provider_policy_version,
    tenant_artifact_policies.recording_retention_seconds,
    tenant_artifact_policies.transcript_retention_seconds,
    tenant_artifact_policies.source_window_seconds,
    tenants.updated_at,
    tenants.created_at
from tenants
join tenant_artifact_policies on tenant_artifact_policies.tenant_id = tenants.id
where tenants.id = $1;

-- name: ListTenants :many
select
    tenants.id::uuid as id,
    tenants.name,
    tenants.created_by_service_id,
    tenants.external_id,
    tenants.default_media_plane,
    tenants.default_media_plane_approved,
    tenants.media_plane_provider_config,
    tenants.storage_provider_config,
    tenants.cors_allowed_origins,
    tenants.logo_key,
    tenants.website,
    tenants.recording_render_mode,
    tenants.recording_chat,
    tenant_artifact_policies.transcription_ceiling,
    tenant_artifact_policies.transcription_default_mode,
    tenant_artifact_policies.transcript_language,
    tenant_artifact_policies.provider_policy_version,
    tenant_artifact_policies.recording_retention_seconds,
    tenant_artifact_policies.transcript_retention_seconds,
    tenant_artifact_policies.source_window_seconds,
    tenants.updated_at,
    tenants.created_at
from tenants
join tenant_artifact_policies on tenant_artifact_policies.tenant_id = tenants.id
where
    (sqlc.narg(service_id)::text IS NULL OR tenants.created_by_service_id = sqlc.narg(service_id))
    AND (
        not sqlc.arg(cursor_set)::boolean
        or (tenants.created_at, tenants.id) < (
            sqlc.arg(cursor_created_at)::timestamptz,
            sqlc.arg(cursor_id)::uuid
        )
    )
order by tenants.created_at desc, tenants.id desc
limit sqlc.arg(page_size)::integer;

-- name: CreateTenant :one
with inserted as (
insert into tenants (
    id,
    name,
    created_by_service_id,
    external_id,
    default_media_plane,
    media_plane_provider_config,
    storage_provider_config,
    cors_allowed_origins,
    logo_key,
    website
) values (
    sqlc.arg(id),
    sqlc.arg(name),
    sqlc.narg(created_by_service_id),
    sqlc.narg(external_id),
    sqlc.narg(default_media_plane),
    sqlc.narg(media_plane_provider_config),
    sqlc.narg(storage_provider_config),
    sqlc.arg(cors_allowed_origins),
    sqlc.narg(logo_key),
    sqlc.narg(website)
)
ON CONFLICT (created_by_service_id, external_id) DO UPDATE
    SET external_id = tenants.external_id
returning id, name, created_by_service_id, external_id, default_media_plane, default_media_plane_approved, media_plane_provider_config, storage_provider_config,
    cors_allowed_origins, logo_key, website, recording_render_mode, recording_chat, updated_at, created_at
), seeded as (
    insert into tenant_artifact_policies (tenant_id)
    select id
    from inserted
    ON CONFLICT (tenant_id) DO UPDATE SET tenant_id = EXCLUDED.tenant_id
    returning
        tenant_id,
        transcription_ceiling,
        transcription_default_mode,
        transcript_language,
        provider_policy_version,
        recording_retention_seconds,
        transcript_retention_seconds,
        source_window_seconds
)
select
    inserted.id::uuid as id,
    inserted.name,
    inserted.created_by_service_id,
    inserted.external_id,
    inserted.default_media_plane,
    inserted.default_media_plane_approved,
    inserted.media_plane_provider_config,
    inserted.storage_provider_config,
    inserted.cors_allowed_origins,
    inserted.logo_key,
    inserted.website,
    inserted.recording_render_mode,
    inserted.recording_chat,
    seeded.transcription_ceiling,
    seeded.transcription_default_mode,
    seeded.transcript_language,
    seeded.provider_policy_version,
    seeded.recording_retention_seconds,
    seeded.transcript_retention_seconds,
    seeded.source_window_seconds,
    inserted.updated_at,
    inserted.created_at
from inserted
join seeded on seeded.tenant_id = inserted.id;

-- name: UpdateTenant :one
with updated_tenant as (
update tenants
set
    recording_render_mode = case
        when sqlc.arg(recording_render_mode_set)::boolean then sqlc.arg(recording_render_mode)::text
        else recording_render_mode
    end,
    recording_chat = case
        when sqlc.arg(recording_chat_set)::boolean then sqlc.arg(recording_chat)::text
        else recording_chat
    end,
    name = case
        when sqlc.arg(name_set)::boolean then sqlc.arg(name)::text
        else name
    end,
    default_media_plane = case
        when sqlc.arg(default_media_plane_set)::boolean then sqlc.narg(default_media_plane)::text
        else default_media_plane
    end,
    default_media_plane_approved = case
        when sqlc.arg(default_media_plane_set)::boolean then sqlc.arg(default_media_plane_approved)::boolean
        else default_media_plane_approved
    end,
    media_plane_provider_config = case
        when sqlc.arg(media_plane_provider_config_set)::boolean then sqlc.narg(media_plane_provider_config)::jsonb
        else media_plane_provider_config
    end,
    storage_provider_config = case
        when sqlc.arg(storage_provider_config_set)::boolean then sqlc.narg(storage_provider_config)::jsonb
        else storage_provider_config
    end,
    cors_allowed_origins = case
        when sqlc.arg(cors_allowed_origins_set)::boolean then sqlc.arg(cors_allowed_origins)::text[]
        else cors_allowed_origins
    end,
    logo_key = case
        when sqlc.arg(logo_key_set)::boolean then sqlc.narg(logo_key)::text
        else logo_key
    end,
    website = case
        when sqlc.arg(website_set)::boolean then sqlc.narg(website)::text
        else website
    end,
    updated_at = now()
where id = sqlc.arg(id)
returning id, name, created_by_service_id, external_id, default_media_plane, default_media_plane_approved, media_plane_provider_config, storage_provider_config,
    cors_allowed_origins, logo_key, website, recording_render_mode, recording_chat, updated_at, created_at
), updated_policy as (
update tenant_artifact_policies
set
    transcript_language = case when sqlc.arg(transcript_language_set)::boolean then sqlc.arg(transcript_language)::text else transcript_language end,
    transcription_ceiling = case
        when sqlc.arg(transcription_ceiling_set)::boolean then sqlc.arg(transcription_ceiling)::text
        else transcription_ceiling
    end,
    transcription_default_mode = case
        when sqlc.arg(transcription_default_mode_set)::boolean then sqlc.arg(transcription_default_mode)::text
        else transcription_default_mode
    end,
    provider_policy_version = case
        when sqlc.arg(provider_policy_version_set)::boolean then sqlc.narg(provider_policy_version)::text
        else provider_policy_version
    end,
    recording_retention_seconds = case
        when sqlc.arg(recording_retention_seconds_set)::boolean then sqlc.narg(recording_retention_seconds)::bigint
        else recording_retention_seconds
    end,
    transcript_retention_seconds = case
        when sqlc.arg(transcript_retention_seconds_set)::boolean then sqlc.narg(transcript_retention_seconds)::bigint
        else transcript_retention_seconds
    end,
    source_window_seconds = case
        when sqlc.arg(source_window_seconds_set)::boolean then sqlc.narg(source_window_seconds)::bigint
        else source_window_seconds
    end,
    updated_at = now()
where tenant_id = (select id from updated_tenant)
returning *
)
select
    updated_tenant.id::uuid as id,
    updated_tenant.name,
    updated_tenant.created_by_service_id,
    updated_tenant.external_id,
    updated_tenant.default_media_plane,
    updated_tenant.default_media_plane_approved,
    updated_tenant.media_plane_provider_config,
    updated_tenant.storage_provider_config,
    updated_tenant.cors_allowed_origins,
    updated_tenant.logo_key,
    updated_tenant.website,
    updated_tenant.recording_render_mode,
    updated_tenant.recording_chat,
    updated_policy.transcription_ceiling,
    updated_policy.transcription_default_mode,
    updated_policy.transcript_language,
    updated_policy.provider_policy_version,
    updated_policy.recording_retention_seconds,
    updated_policy.transcript_retention_seconds,
    updated_policy.source_window_seconds,
    updated_tenant.updated_at,
    updated_tenant.created_at
from updated_tenant
join updated_policy on updated_policy.tenant_id = updated_tenant.id;

-- name: GetTenantCORSAllowedOrigins :one
select cors_allowed_origins
from tenants
where id = sqlc.arg(id);

-- name: FindServiceTenantID :one
SELECT id FROM tenants
WHERE created_by_service_id = sqlc.arg(service_id) AND external_id = sqlc.arg(external_id);
