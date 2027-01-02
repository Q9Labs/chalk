-- name: CreateTranscriptionCleanupJob :one
-- Re-enqueueing a job that is already due as soon or sooner changes nothing, so it leaves updated_at alone. Only
-- claims, retries, completions and lease recovery move it, which transcript-redrive relies on to tell a recent
-- claim (whose signed DELETE URL may still be live) from routine enqueue polling.
insert into transcription_cleanup_jobs (
    id, tenant_id, recording_id, transcript_id, object_key, object_kind, due_at
) values (
    sqlc.arg(id), sqlc.arg(tenant_id), sqlc.arg(recording_id),
    sqlc.narg(transcript_id), sqlc.arg(object_key), sqlc.arg(object_kind),
    sqlc.arg(due_at)
)
on conflict (recording_id, object_key) do update set
    due_at = least(transcription_cleanup_jobs.due_at, excluded.due_at),
    updated_at = case when excluded.due_at < transcription_cleanup_jobs.due_at then now() else transcription_cleanup_jobs.updated_at end
returning *;


-- name: CreateTranscriptionCleanupJobs :exec
insert into transcription_cleanup_jobs (
    id, tenant_id, recording_id, transcript_id, object_key, object_kind, due_at
)
select gen_random_uuid(), sqlc.arg(tenant_id), sqlc.arg(recording_id),
    sqlc.narg(transcript_id), objects.object_key, objects.object_kind, sqlc.arg(due_at)
from (
    select unnest(sqlc.slice('final_artifact_keys')::text[]) as object_key, 'final_artifact' as object_kind
    union all
    select unnest(sqlc.slice('temp_result_keys')::text[]) as object_key, 'temp_result' as object_kind
) objects
on conflict (recording_id, object_key) do update set
    due_at = least(transcription_cleanup_jobs.due_at, excluded.due_at),
    updated_at = now();

-- name: ClaimTranscriptionCleanupJob :one
with expired_terminal as (
    update transcription_cleanup_jobs
    set state = 'dead_letter', error_code = 'lease_expired',
        error_detail = 'cleanup lease expired at attempt limit',
        lease_token_hash = null, lease_owner = null, lease_expires_at = null,
        updated_at = now()
    where state = 'leased' and lease_expires_at <= sqlc.arg(now)::timestamptz
      and attempt_count >= attempt_limit
    returning id
), candidate as (
    select id from transcription_cleanup_jobs
    where (
        (state in ('pending', 'retryable') and due_at <= sqlc.arg(now)::timestamptz)
        or (state = 'leased' and lease_expires_at <= sqlc.arg(now)::timestamptz and attempt_count < attempt_limit)
        or (object_kind = 'recording_delete' and state = 'dead_letter' and updated_at <= sqlc.arg(now)::timestamptz - interval '1 hour')
    )
      and (object_kind <> 'recording_delete' or sqlc.arg(lease_owner) = 'recording-source-cleanup')
      and not exists (select 1 from expired_terminal e where e.id = transcription_cleanup_jobs.id)
    order by due_at asc, created_at asc, id asc
    for update skip locked
    limit 1
)
update transcription_cleanup_jobs jobs
set state = 'leased',
    attempt_count = case when jobs.state = 'dead_letter' then 1 else jobs.attempt_count + 1 end,
    lease_token_hash = sqlc.arg(lease_token_hash), lease_owner = sqlc.arg(lease_owner),
    lease_expires_at = sqlc.arg(lease_expires_at), error_code = null, error_detail = null, updated_at = now()
from candidate
where jobs.id = candidate.id and (jobs.attempt_count < jobs.attempt_limit or jobs.state = 'dead_letter')
returning jobs.*;

-- name: GetTranscriptionCleanupJob :one
select * from transcription_cleanup_jobs where id = sqlc.arg(id);

-- name: CompleteTranscriptionCleanupJob :one
update transcription_cleanup_jobs
set state = 'completed', verified_at = now(), lease_token_hash = null,
    lease_owner = null, lease_expires_at = null, updated_at = now()
where id = sqlc.arg(id) and state = 'leased' and attempt_count = sqlc.arg(attempt)
  and lease_owner = sqlc.arg(lease_owner) and lease_token_hash = sqlc.arg(lease_token_hash)
  and lease_expires_at > sqlc.arg(now)::timestamptz
returning *;

-- name: RetryTranscriptionCleanupJob :one
-- terminal is the finished decision to give up, made by the Go jobqueue package with the attempt limit in hand.
update transcription_cleanup_jobs
set state = case when sqlc.arg(terminal)::boolean then 'dead_letter' else 'retryable' end,
    due_at = sqlc.arg(due_at), error_code = sqlc.arg(error_code), error_detail = sqlc.narg(error_detail),
    lease_token_hash = null, lease_owner = null, lease_expires_at = null, updated_at = now()
where id = sqlc.arg(id) and state = 'leased' and attempt_count = sqlc.arg(attempt)
  and lease_owner = sqlc.arg(lease_owner) and lease_token_hash = sqlc.arg(lease_token_hash)
  and lease_expires_at > sqlc.arg(now)::timestamptz
returning *;

-- name: RecoverExpiredTranscriptionCleanupJobs :many
update transcription_cleanup_jobs
set state = case when attempt_count >= attempt_limit then 'dead_letter' else 'retryable' end,
    due_at = sqlc.arg(due_at), error_code = 'lease_expired', error_detail = 'cleanup lease expired',
    lease_token_hash = null, lease_owner = null, lease_expires_at = null, updated_at = now()
where state = 'leased' and lease_expires_at <= sqlc.arg(now)::timestamptz
returning *;
