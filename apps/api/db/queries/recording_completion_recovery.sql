-- name: LockRecordingCompletionRecovery :one
select recording_id from recording_pipelines
where tenant_id = sqlc.arg(tenant_id) and recording_id = sqlc.arg(recording_id)
for update;

-- name: GetRecordingCompletionRecovery :one
select recovery.* from recording_completion_recoveries recovery
join recording_jobs jobs on jobs.id = recovery.job_id
where jobs.tenant_id = sqlc.arg(tenant_id) and jobs.recording_id = sqlc.arg(recording_id);

-- name: GetRecordingCompletionRecoveryCandidate :one
-- Names the first rule that refuses the recording, or nothing when it can be recovered. A recording has one capture job,
-- so a job that has failed for good means that no recorder works on it.
select jobs.id, candidate.source_expires_at,
    (case
        when pipelines.capture_completed_at is not null then 'already_finished'
        when jobs.state <> 'terminal_failure' or pipelines.state <> 'terminal_failure' then 'capture_not_given_up'
        when pipelines.capture_ready_at is null then 'never_started_recording'
        when pipelines.stop_requested_at is null then 'class_still_running'
        -- Sync deletes its row seven days after the class. Before the class has ended, a missing row is no proof of that.
        when sync_recordings.recording_id is null and episodes.status <> 'ended' then 'class_still_running'
        when candidate.source_expires_at <= clock_timestamp() then 'source_expired'
        -- An earlier release ended a capture on its tenth attempt, before anything tried to finish it.
        when completion.attempts = 0 and not exists (
            select 1 from recording_bundles bundle where bundle.recording_id = jobs.recording_id and bundle.codec <> 'gap') then 'no_media_stored'
        when completion.attempts between 1 and 2 then 'automatic_attempts_unused'
        when completion.attempts >= 3 and sync_recordings.status <> 'stopped' then 'stop_not_confirmed'
        -- The end of the class is a stop too. While the class goes on, only the recorder's own confirmation counts.
        when completion.attempts >= 3 and episodes.status <> 'ended' and not exists (select 1 from sync_external_operations operation
            where operation.tenant_id = jobs.tenant_id and operation.episode_id = jobs.episode_id
              and operation.recording_id = jobs.recording_id
              and operation.payload ->> 'stopOperationId' = sync_recordings.stop_external_operation_id::text
              and operation.payload -> 'captureEpoch' = to_jsonb(pipelines.capture_epoch)
              and operation.operation_name = 'recording_capture_stopped' and operation.status = 'applied') then 'stop_not_confirmed'
        -- No worker can claim it, so the one recovery it gets would be spent on nothing.
        when not recording_capture_finishable(jobs.recording_id) then 'not_finishable'
        else '' end)::text as refused_by
from recording_jobs jobs
join recording_pipelines pipelines on pipelines.recording_id = jobs.recording_id
join episodes on episodes.id = jobs.episode_id
left join sync_recordings on sync_recordings.tenant_id = jobs.tenant_id and sync_recordings.recording_id = jobs.recording_id
cross join lateral (
    -- The clean-up deletes the pieces this long after the capture ended, also when the class went on without it.
    select (least(pipelines.stop_requested_at, jobs.terminal_at) + recording_deferred_retention_seconds(episodes.config_snapshot) * interval '1 second')::timestamptz as source_expires_at
) candidate
cross join lateral (
    select count(*) as attempts from recording_job_attempt_authorities authority
    where authority.job_id = jobs.id
      and (convert_from(authority.envelope_bytes, 'UTF8')::jsonb ->> 'completion_only')::boolean
) completion
where jobs.tenant_id = sqlc.arg(tenant_id) and jobs.recording_id = sqlc.arg(recording_id)
  and jobs.kind = 'capture'
for update of jobs;

-- name: ListRecordingCompletionRecoveryBundles :many
select object_key, byte_size, checksum from recording_bundles
where tenant_id = sqlc.arg(tenant_id) and recording_id = sqlc.arg(recording_id)
order by sequence_number;

-- name: RequestRecordingCompletionRecovery :one
with audit as (
    insert into recording_completion_recoveries (
        job_id, request_id, operator, reason, attempt_count, fencing_generation,
        error_code, error_detail, failed_at, source_expires_at
    )
    select recording_jobs.id, sqlc.arg(request_id), sqlc.arg(operator), sqlc.arg(reason), attempt_count,
        fencing_generation, error_code, error_detail, terminal_at, sqlc.arg(source_expires_at)
    from recording_jobs
    where recording_jobs.id = sqlc.arg(job_id) and state = 'terminal_failure'
      and sqlc.arg(source_expires_at)::timestamptz > clock_timestamp()
    returning job_id
), queued as (
    update recording_jobs set state = 'pending', available_at = now(), updated_at = now()
    where recording_jobs.id in (select job_id from audit)
    returning recording_jobs.recording_id
)
update recording_pipelines set state = 'retryable_failure', updated_at = now()
where recording_pipelines.recording_id in (select queued.recording_id from queued)
returning recording_pipelines.recording_id;
