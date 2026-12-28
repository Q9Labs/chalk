-- name: ListRecordingsWithForgettablePieces :many
-- Only whole recordings, so a recording has the records of all its pieces or of none.
select recordings.id
from recordings
where exists (select 1 from recording_bundles bundles where bundles.recording_id = recordings.id)
  and not exists (
      select 1 from recording_bundles bundles
      where bundles.recording_id = recordings.id
        and not recording_piece_file_gone(bundles.recording_id, bundles.object_key)
  )
  and not exists (
      select 1 from recording_jobs jobs
      where jobs.recording_id = recordings.id
        and jobs.state in ('pending', 'leased', 'retryable_failure')
  )
order by recordings.id
limit sqlc.arg(page_size)::integer;

-- name: ForgetRecordingBundles :execrows
delete from recording_bundles bundles
where bundles.recording_id = sqlc.arg(recording_id)
  and recording_piece_file_gone(bundles.recording_id, bundles.object_key);

-- name: ForgetRecordingBundleAllocations :many
-- An allocation that never got a file has no cleanup job, so it stays.
delete from recording_bundle_allocations allocations
where allocations.recording_id = sqlc.arg(recording_id)
  and recording_piece_file_gone(allocations.recording_id, allocations.object_key)
returning allocations.object_key;

-- name: ForgetRecordingPieceCleanupJobs :execrows
delete from transcription_cleanup_jobs cleanup
where cleanup.recording_id = sqlc.arg(recording_id)
  and cleanup.object_key = any(sqlc.arg(object_keys)::text[])
  and cleanup.object_kind = 'recording_source'
  and cleanup.state = 'completed';
