-- +goose NO TRANSACTION
-- +goose Up
-- Three queries read a whole table on every call in production (week to 22 December 2026), 45% of all database time.
-- Every statement commits on its own. A build that is cut off leaves an invalid index that no query uses, so each index is
-- dropped before it is created and a rerun builds it again.
-- chalk:removed-in #2116
-- ClaimTranscriptionCleanupJob also retries failed recording deletions. That arm had no index, so each of 53,939
-- claims read the 362,000-row table (114 ms). There are no such rows today, so this index is empty.
drop index concurrently if exists transcription_cleanup_jobs_failed_delete_idx;
create index concurrently transcription_cleanup_jobs_failed_delete_idx on transcription_cleanup_jobs (updated_at)
    where object_kind = 'recording_delete' and state = 'dead_letter';
-- A whiteboard client that fell behind reads the changes after its revision: 54,000 calls of 28,000 rows each.
drop index concurrently if exists sync_whiteboard_operation_receipts_scene_revision_idx;
create index concurrently sync_whiteboard_operation_receipts_scene_revision_idx
    on sync_whiteboard_operation_receipts (tenant_id, episode_id, scene_id, revision)
    where operation_name in ('submit_update', 'set_presentation');
-- A recorder's claim is authorized by its lease owner, the worker id as text: 279,000 calls of 3,600 rows each.
drop index concurrently if exists recording_fleet_nodes_lease_owner_idx;
create index concurrently recording_fleet_nodes_lease_owner_idx on recording_fleet_nodes ((worker_id::text));

-- +goose Down
drop index concurrently if exists recording_fleet_nodes_lease_owner_idx;
drop index concurrently if exists sync_whiteboard_operation_receipts_scene_revision_idx;
drop index concurrently if exists transcription_cleanup_jobs_failed_delete_idx;
