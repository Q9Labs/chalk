-- name: GetTenantRecording :one
select
    id,
    tenant_id,
    space_id,
    episode_id,
    status,
    storage_provider,
    storage_key,
    storage_content_type,
    storage_size,
    storage_checksum,
    duration_millis,
    completed_at,
    metadata,
    failure_code,
    failed_at,
    deleted_at,
    deleted_by,
    deletion_completed_at,
    updated_at,
    created_at
from recordings
where
    tenant_id = sqlc.arg(tenant_id)
    and id = sqlc.arg(id)
    and status <> 'deleted';

-- name: GetTenantRecordingTombstone :one
select
    id,
    tenant_id,
    space_id,
    episode_id,
    status,
    storage_provider,
    storage_key,
    storage_content_type,
    storage_size,
    storage_checksum,
    duration_millis,
    completed_at,
    metadata,
    failure_code,
    failed_at,
    deleted_at,
    deleted_by,
    deletion_completed_at,
    updated_at,
    created_at
from recordings
where
    tenant_id = sqlc.arg(tenant_id)
    and id = sqlc.arg(id);

-- name: ListTenantRecordings :many
select
    id,
    tenant_id,
    space_id,
    episode_id,
    status,
    storage_provider,
    storage_key,
    storage_content_type,
    storage_size,
    storage_checksum,
    duration_millis,
    completed_at,
    metadata,
    failure_code,
    failed_at,
    deleted_at,
    deleted_by,
    deletion_completed_at,
    updated_at,
    created_at
from recordings
where
    tenant_id = sqlc.arg(tenant_id)
    and status <> 'deleted'
    and (
        sqlc.narg(episode_id)::uuid is null
        or episode_id = sqlc.narg(episode_id)::uuid
    )
    and (
        sqlc.narg(space_id)::uuid is null
        or space_id = sqlc.narg(space_id)::uuid
    )
    and (
        not sqlc.arg(cursor_set)::boolean
        or (created_at, id) < (
            sqlc.arg(cursor_created_at)::timestamptz,
            sqlc.arg(cursor_id)::uuid
        )
    )
order by created_at desc, id desc
limit sqlc.arg(page_size)::integer;

-- name: ListTenantSpaceRecordings :many
select
    id,
    tenant_id,
    space_id,
    episode_id,
    status,
    storage_provider,
    storage_key,
    storage_content_type,
    storage_size,
    storage_checksum,
    duration_millis,
    completed_at,
    metadata,
    failure_code,
    failed_at,
    deleted_at,
    deleted_by,
    deletion_completed_at,
    updated_at,
    created_at
from recordings
where
    tenant_id = sqlc.arg(tenant_id)
    and space_id = sqlc.arg(space_id)
    and status <> 'deleted'
    and (
        sqlc.narg(episode_id)::uuid is null
        or episode_id = sqlc.narg(episode_id)::uuid
    )
    and (
        not sqlc.arg(cursor_set)::boolean
        or (created_at, id) < (
            sqlc.arg(cursor_created_at)::timestamptz,
            sqlc.arg(cursor_id)::uuid
        )
    )
order by created_at desc, id desc
limit sqlc.arg(page_size)::integer;

-- name: LockRecordingLifecycleAdmission :exec
select pg_advisory_xact_lock(hashtextextended('recording-lifecycle:' || sqlc.arg(recording_id)::text, 0));

-- name: LockTenantRecordingForLifecycle :one
select id, status
from recordings
where tenant_id = sqlc.arg(tenant_id)
  and id = sqlc.arg(id)
for no key update;

-- name: LockRecordingForLifecycle :one
select id, status
from recordings
where id = sqlc.arg(id)
for update;

-- name: LockRecordingPipelineForDelete :one
select *
from recording_pipelines
where tenant_id = sqlc.arg(tenant_id)
  and recording_id = sqlc.arg(recording_id)
for update;

-- name: CountActiveRecordingJobsForDelete :one
select count(*)::integer
from recording_jobs jobs
where jobs.tenant_id = sqlc.arg(tenant_id)
  and jobs.recording_id = sqlc.arg(recording_id)
  and state in ('pending', 'leased', 'retryable_failure');

-- name: CountActiveArtifactJobsForDelete :one
select count(*)::integer
from artifact_jobs jobs
where jobs.tenant_id = sqlc.arg(tenant_id)
  and jobs.recording_id = sqlc.arg(recording_id)
  and state in ('pending', 'leased', 'retryable');

-- name: ListTenantRecordingDeleteObjectKeys :many
with keys as (
    select storage_key as object_key, false as shared
    from recordings recordings
    where recordings.tenant_id = sqlc.arg(tenant_id) and recordings.id = sqlc.arg(recording_id) and storage_key is not null
    union all
    select object_key, false
    from recording_artifacts objects
    where objects.tenant_id = sqlc.arg(tenant_id) and objects.recording_id = sqlc.arg(recording_id)
    union all
    select object_key, false
    from recording_bundles objects
    where objects.tenant_id = sqlc.arg(tenant_id) and objects.recording_id = sqlc.arg(recording_id)
    union all
    select object_key, false
    from recording_bundle_allocations objects
    where objects.tenant_id = sqlc.arg(tenant_id) and objects.recording_id = sqlc.arg(recording_id)
    union all
    select presentation_object_key, false
    from recording_presentations objects
    where objects.tenant_id = sqlc.arg(tenant_id) and objects.recording_id = sqlc.arg(recording_id)
    union all
    select asset_manifest_object_key, false
    from recording_presentations objects
    where objects.tenant_id = sqlc.arg(tenant_id) and objects.recording_id = sqlc.arg(recording_id)
    union all
    select object_key, false
    from recording_render_object_allocations objects
    where objects.tenant_id = sqlc.arg(tenant_id) and objects.recording_id = sqlc.arg(recording_id)
    union all
    select manifest_key, false
    from recording_transcription_sources objects
    where objects.tenant_id = sqlc.arg(tenant_id) and objects.recording_id = sqlc.arg(recording_id)
    union all
    select storage_key, false
    from recording_transcription_source_chunks objects
    where objects.tenant_id = sqlc.arg(tenant_id) and objects.recording_id = sqlc.arg(recording_id)
    union all
    select artifact_key, false
    from transcriptions objects
    where objects.tenant_id = sqlc.arg(tenant_id) and objects.recording_id = sqlc.arg(recording_id) and artifact_key is not null
    union all
    select source_manifest_key, false
    from transcriptions objects
    where objects.tenant_id = sqlc.arg(tenant_id) and objects.recording_id = sqlc.arg(recording_id) and source_manifest_key is not null
    union all
    select objects.storage_key, false
    from transcript_chunks objects
    join transcriptions owner on owner.id = objects.transcript_id
    where objects.tenant_id = sqlc.arg(tenant_id) and owner.recording_id = sqlc.arg(recording_id)
    union all
    select objects.result_key, false
    from transcript_chunks objects
    join transcriptions owner on owner.id = objects.transcript_id
    where objects.tenant_id = sqlc.arg(tenant_id) and owner.recording_id = sqlc.arg(recording_id)
    union all
    select objects.result_key, false
    from transcription_chunk_results objects
    join transcript_chunks chunks on chunks.id = objects.chunk_id
    join transcriptions owner on owner.id = chunks.transcript_id
    where chunks.tenant_id = sqlc.arg(tenant_id) and owner.recording_id = sqlc.arg(recording_id)
    union all
    select object_key, true
    from recording_presentation_assets objects
    where objects.tenant_id = sqlc.arg(tenant_id) and objects.recording_id = sqlc.arg(recording_id)
    union all
    select object_key, false
    from transcription_cleanup_jobs objects
    where objects.tenant_id = sqlc.arg(tenant_id) and objects.recording_id = sqlc.arg(recording_id)
)
select object_key, bool_and(shared) as shared
from keys
where object_key <> ''
group by object_key
order by object_key;

-- name: ListTenantRecordingDeleteArtifactAttempts :many
select jobs.artifact_kind, jobs.transcript_id, jobs.attempt_count,
    chunks.generation, chunks.chunk_index
from artifact_jobs jobs
left join transcript_chunks chunks on chunks.id = jobs.chunk_id
where jobs.tenant_id = sqlc.arg(tenant_id)
  and jobs.recording_id = sqlc.arg(recording_id)
  and jobs.artifact_kind in ('transcription_chunk', 'transcription_finalize')
  and jobs.transcript_id is not null
order by jobs.artifact_kind, jobs.transcript_id, chunks.chunk_index;

-- name: TombstoneRecordingTranscripts :many
update transcriptions
set status = 'deleted',
    deleted_at = coalesce(deleted_at, now()),
    metadata = null,
    artifact_key = null,
    artifact_sha256 = null,
    artifact_size = null,
    artifact_content_type = null,
    source_manifest_key = null,
    source_manifest_sha256 = null,
    source_manifest_size = null,
    source_manifest_content_type = null,
    updated_at = now()
where tenant_id = sqlc.arg(tenant_id)
  and recording_id = sqlc.arg(recording_id)
  and status <> 'deleted'
returning *;

-- name: MarkRecordingTranscriptionSourceDeleted :exec
update recording_transcription_sources
set status = 'deleted',
    lease_transcript_id = null,
    lease_expires_at = null,
    cleanup_due_at = now(),
    deleted_at = coalesce(deleted_at, now()),
    updated_at = now()
where tenant_id = sqlc.arg(tenant_id)
  and recording_id = sqlc.arg(recording_id)
  and status <> 'deleted';

-- name: MarkRecordingPipelineDeleted :exec
update recording_pipelines
set state = 'deleted', updated_at = now()
where tenant_id = sqlc.arg(tenant_id)
  and recording_id = sqlc.arg(recording_id)
  and state <> 'deleted';

-- name: TombstoneTenantRecording :one
update recordings
set status = 'deleted',
    storage_key = null,
    storage_content_type = null,
    storage_size = null,
    storage_checksum = null,
    duration_millis = null,
    completed_at = null,
    metadata = null,
    failure_code = null,
    failed_at = null,
    deleted_at = now(),
    deleted_by = sqlc.arg(deleted_by),
    updated_at = now()
where tenant_id = sqlc.arg(tenant_id)
  and id = sqlc.arg(id)
  and status <> 'deleted'
returning *;

-- name: EnableRecordingContentErasure :exec
select set_config('chalk.recording_content_erasure', 'on', true);

-- name: ScrubRecordingPresentationBaselineContent :exec
update recording_presentation_baselines
set profile = jsonb_build_object('version', profile_version),
    space_name = 'deleted',
    episode_folded_state = '{}'::jsonb,
    participant_facts = '[]'::jsonb,
    whiteboard_scene_id = null,
    whiteboard_revision = null,
    whiteboard_snapshot = null
where tenant_id = sqlc.arg(tenant_id)
  and recording_id = sqlc.arg(recording_id);

-- name: ScrubRecordingPresentationSourceContent :exec
update recording_presentation_sources
set episode_control_events = '[]'::jsonb,
    participant_facts = '[]'::jsonb,
    initial_chat_messages = '[]'::jsonb,
    whiteboard_events = '[]'::jsonb
where tenant_id = sqlc.arg(tenant_id)
  and recording_id = sqlc.arg(recording_id);

-- name: DeleteRecordingPresentationReactionContent :exec
delete from recording_presentation_reactions
where tenant_id = sqlc.arg(tenant_id)
  and recording_id = sqlc.arg(recording_id);

-- name: DeleteRecordingScreenAnnotationChanges :exec
delete from recording_screen_annotation_changes
where tenant_id = sqlc.arg(tenant_id)
  and recording_id = sqlc.arg(recording_id);

-- name: DeleteRecordingScreenAnnotationLayers :exec
delete from recording_screen_annotation_layers
where tenant_id = sqlc.arg(tenant_id)
  and recording_id = sqlc.arg(recording_id);

-- name: DeleteRecordingScreenAnnotationBudgets :exec
delete from recording_screen_annotation_budgets
where recording_id = sqlc.arg(recording_id);

-- name: GetRecordingDeleteWriteDrain :one
select max(deadline)::timestamptz as deadline
from (
    select max(expires_at) as deadline from recording_bundle_allocations objects
    where objects.tenant_id = sqlc.arg(tenant_id) and objects.recording_id = sqlc.arg(recording_id)
    union all
    select max(upload_expires_at) from recording_render_object_allocations objects
    where objects.tenant_id = sqlc.arg(tenant_id) and objects.recording_id = sqlc.arg(recording_id)
    union all
    select max(lease_expires_at) from recording_transcription_sources objects
    where objects.tenant_id = sqlc.arg(tenant_id) and objects.recording_id = sqlc.arg(recording_id)
    union all
    select max(lease_expires_at) from artifact_jobs objects
    where objects.tenant_id = sqlc.arg(tenant_id) and objects.recording_id = sqlc.arg(recording_id)
      and objects.artifact_kind in ('transcription_chunk', 'transcription_finalize')
    union all
    select max(updated_at) + make_interval(secs => 900) from artifact_jobs objects
    where objects.tenant_id = sqlc.arg(tenant_id) and objects.recording_id = sqlc.arg(recording_id)
      and objects.artifact_kind in ('transcription_chunk', 'transcription_finalize')
) deadlines;


-- name: QueueRecordingDeleteCleanupJob :one
insert into transcription_cleanup_jobs (
    id, tenant_id, recording_id, transcript_id, object_key, object_kind, due_at
) values (
    sqlc.arg(id), sqlc.arg(tenant_id), sqlc.arg(recording_id),
    null, sqlc.arg(object_key), 'recording_delete', sqlc.arg(due_at)
)
on conflict (recording_id, object_key) do update set
    transcript_id = null,
    object_kind = 'recording_delete',
    due_at = excluded.due_at,
    state = 'pending',
    attempt_count = 0,
    lease_token_hash = null,
    lease_owner = null,
    lease_expires_at = null,
    error_code = null,
    error_detail = null,
    verified_at = null,
    provider_copy_status = 'not_applicable',
    updated_at = now()
returning *;

-- name: SettleRecordingDeletionIfClean :one
update recordings
set deletion_completed_at = now(),
    updated_at = now()
where recordings.tenant_id = sqlc.arg(tenant_id)
  and recordings.id = sqlc.arg(recording_id)
  and recordings.status = 'deleted'
  and deletion_completed_at is null
  and not exists (
      select 1
      from transcription_cleanup_jobs
      where transcription_cleanup_jobs.tenant_id = sqlc.arg(tenant_id)
        and transcription_cleanup_jobs.recording_id = sqlc.arg(recording_id)
        and transcription_cleanup_jobs.object_kind = 'recording_delete'
        and transcription_cleanup_jobs.state <> 'completed'
  )
returning deletion_completed_at;

-- name: LockRecordingTranscriptionSourceForDelete :one
select recording_id
from recording_transcription_sources
where tenant_id = sqlc.arg(tenant_id)
  and recording_id = sqlc.arg(recording_id)
for update;
