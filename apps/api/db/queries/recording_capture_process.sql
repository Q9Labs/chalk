-- name: LockRecordingCaptureProcess :one
-- Waits for a claim in progress, which holds this row for share, and keeps a new one out.
select process_number, process_id
from recording_colocated_capture_workers
where worker_id = sqlc.arg(worker_id) and state = 'active'
for update;

-- name: RegisterRecordingCaptureProcess :exec
update recording_colocated_capture_workers
set process_number = process_number + 1, process_id = sqlc.arg(process_id)::uuid, updated_at = now()
where worker_id = sqlc.arg(worker_id);

-- name: EndRecordingCaptureLeases :many
-- Ends the capture leases of a worker whose process is gone, for RecoverExpiredRecordingJobs to put back. Only captures: a
-- job of any other kind keeps its lease until it runs out. Nothing the dead process still has under way can revive or use
-- a lease, because every write names the lease's token and the token changes here. The time alone would not do: a statement
-- that began before this one and waited for the row still compares with its own, earlier now().
-- A piece being stored at this moment holds the row too, so this waits for it and the recovery sees it.
update recording_jobs
set lease_token = gen_random_uuid()::text, lease_expires_at = clock_timestamp(),
    error_code = 'recorder_process_ended', error_detail = 'stage=capture outcome=process_ended error_class=unknown',
    updated_at = now()
where kind = 'capture' and state = 'leased' and lease_owner = sqlc.arg(worker_id)::uuid::text
returning id;

-- name: RecordingCaptureProcessReplaced :one
-- True when the worker beside a call's node now works through another process than the one that asks.
select exists (
    select 1 from recording_colocated_capture_workers
    where worker_id = sqlc.arg(worker_id) and state = 'active'
      and process_id is distinct from sqlc.arg(process_id)::uuid
)::boolean as replaced;
