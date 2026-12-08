-- name: GetTranscriptForRedrive :one
select t.id, t.tenant_id, t.recording_id, t.status, source.status as source_status,
    source.expires_at as source_expires_at, source.deleted_at as source_deleted_at
from transcriptions t
left join recording_transcription_sources source
  on source.recording_id = t.recording_id and source.tenant_id = t.tenant_id
where t.id = sqlc.arg(transcript_id);

-- name: ListTranscriptRedriveChunks :many
-- The chunk jobs a redrive revives: everything that neither completed nor is still running.
select jobs.id, jobs.state, jobs.error_code, chunks.chunk_index, chunks.storage_key, chunks.size
from artifact_jobs jobs
join transcript_chunks chunks on chunks.id = jobs.chunk_id
where jobs.transcript_id = sqlc.arg(transcript_id)
  and jobs.artifact_kind = 'transcription_chunk'
  and jobs.state in ('dead_letter', 'cancelled')
order by chunks.chunk_index;

-- name: RedriveTranscript :one
-- Reopens a terminal_failure Transcript whose source audio is still retained: the source is leased back to it
-- until two hours past its expiry (as a first lease would be), and its dead-lettered and cancelled chunk jobs get
-- fresh attempts. Completed chunks are kept, and the finalizer runs as usual once the last chunk completes.
with transcript as (
    select t.id, t.tenant_id, t.recording_id from transcriptions t
    where t.id = sqlc.arg(transcript_id) and t.status = 'terminal_failure'
    for update
), source as (
    update recording_transcription_sources s
    set status = 'leased', lease_transcript_id = transcript.id, lease_expires_at = s.expires_at + interval '2 hours',
        cleanup_due_at = null, updated_at = now()
    from transcript
    where s.recording_id = transcript.recording_id and s.tenant_id = transcript.tenant_id
      and s.status = 'cleanup_pending' and s.deleted_at is null and s.expires_at > now()
    returning s.lease_expires_at
), reopened as (
    update transcriptions t set status = 'transcribing', updated_at = now()
    from transcript where t.id = transcript.id and exists (select 1 from source)
    returning t.id
), revived as (
    update artifact_jobs jobs
    set state = 'retryable', attempt_count = 0, available_at = now(), error_code = null, error_detail = null,
        terminal_at = null, lease_token_hash = null, lease_owner = null, lease_expires_at = null, updated_at = now()
    from reopened
    where jobs.transcript_id = reopened.id and jobs.artifact_kind = 'transcription_chunk'
      and jobs.state in ('dead_letter', 'cancelled')
    returning jobs.id
)
select (select lease_expires_at from source)::timestamptz as source_deadline,
    (select count(*) from revived)::bigint as revived_jobs;
