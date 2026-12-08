-- name: GetTranscriptForRedrive :one
select t.id, t.tenant_id, t.recording_id, t.status, source.status as source_status,
    source.expires_at as source_expires_at, source.deleted_at as source_deleted_at,
    source.manifest_key as source_manifest_key, source.manifest_size as source_manifest_size,
    (
        select count(*) from transcription_cleanup_jobs cleanup
        where cleanup.recording_id = t.recording_id
          and cleanup.object_kind in ('source_manifest', 'source_chunk')
          and cleanup.state <> 'completed'
          and (cleanup.state = 'leased' or (cleanup.attempt_count > 0 and cleanup.updated_at > now() - interval '10 minutes'))
    )::bigint as source_cleanup_in_flight
from transcriptions t
left join recording_transcription_sources source
  on source.recording_id = t.recording_id and source.tenant_id = t.tenant_id
where t.id = sqlc.arg(transcript_id);

-- name: ListTranscriptRedriveChunks :many
-- The chunk jobs a redrive revives: everything that neither completed nor is still running.
select jobs.id, jobs.state, jobs.error_code, jobs.attempt_count, chunks.chunk_index, chunks.storage_key, chunks.size
from artifact_jobs jobs
join transcript_chunks chunks on chunks.id = jobs.chunk_id
where jobs.transcript_id = sqlc.arg(transcript_id)
  and jobs.artifact_kind = 'transcription_chunk'
  and jobs.state in ('dead_letter', 'cancelled')
order by chunks.chunk_index;

-- name: RedriveTranscript :one
-- Reopens a terminal_failure Transcript whose source audio is still retained: the source is leased back to it
-- until two hours past its expiry (as a first lease would be), its queued source deletions are withdrawn, and its
-- dead-lettered and cancelled chunk jobs get four more attempts. Completed chunks are kept, and the finalizer runs
-- as usual once the last chunk completes.
--
-- Source cleanup jobs are locked first. If one is leased, or was claimed in the last ten minutes (a dispatcher's
-- signed DELETE URL lives five), a deletion may be in flight, so the statement changes nothing.
--
-- Attempt counts are kept and the limit raised instead, because a chunk's result object is keyed by its attempt
-- number: restarting the count would collide with results earlier attempts uploaded and hide them from cleanup.
with transcript as (
    select t.id, t.tenant_id, t.recording_id from transcriptions t
    where t.id = sqlc.arg(transcript_id) and t.status = 'terminal_failure'
    for update
), source_cleanup as (
    select cleanup.id, cleanup.state, cleanup.attempt_count, cleanup.updated_at
    from transcription_cleanup_jobs cleanup
    join transcript on transcript.recording_id = cleanup.recording_id
    where cleanup.object_kind in ('source_manifest', 'source_chunk')
    for update of cleanup
), eligible as (
    select transcript.* from transcript
    where not exists (
        select 1 from source_cleanup
        where source_cleanup.state <> 'completed'
          and (source_cleanup.state = 'leased' or (source_cleanup.attempt_count > 0 and source_cleanup.updated_at > now() - interval '10 minutes'))
    )
      and not exists (
        select 1 from artifact_jobs spent
        where spent.transcript_id = transcript.id and spent.artifact_kind = 'transcription_chunk'
          and spent.state in ('dead_letter', 'cancelled') and spent.attempt_count + 4 > 32
    )
), source as (
    update recording_transcription_sources s
    set status = 'leased', lease_transcript_id = eligible.id, lease_expires_at = s.expires_at + interval '2 hours',
        cleanup_due_at = null, updated_at = now()
    from eligible
    where s.recording_id = eligible.recording_id and s.tenant_id = eligible.tenant_id
      and s.status = 'cleanup_pending' and s.deleted_at is null and s.expires_at > now()
    returning s.lease_expires_at
), withdrawn as (
    delete from transcription_cleanup_jobs cleanup
    using source_cleanup
    where cleanup.id = source_cleanup.id and source_cleanup.state <> 'completed'
      and exists (select 1 from source)
    returning cleanup.id
), reopened as (
    update transcriptions t set status = 'transcribing', updated_at = now()
    from eligible where t.id = eligible.id and exists (select 1 from source)
    returning t.id
), revived as (
    update artifact_jobs jobs
    set state = 'retryable', attempt_limit = jobs.attempt_count + 4, available_at = now(), error_code = null,
        error_detail = null, terminal_at = null, lease_token_hash = null, lease_owner = null, lease_expires_at = null,
        updated_at = now()
    from reopened
    where jobs.transcript_id = reopened.id and jobs.artifact_kind = 'transcription_chunk'
      and jobs.state in ('dead_letter', 'cancelled')
    returning jobs.id
)
select (select lease_expires_at from source)::timestamptz as source_deadline,
    (select count(*) from revived)::bigint as revived_jobs,
    (select count(*) from withdrawn)::bigint as withdrawn_cleanup_jobs;
