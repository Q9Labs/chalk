-- +goose NO TRANSACTION
-- +goose Up
-- The failure-code trigger and the recording-evidence reader both find a Transcript's jobs by transcript_id,
-- which until now scanned artifact_jobs.
create index concurrently if not exists artifact_jobs_transcript_idx on artifact_jobs (transcript_id) where transcript_id is not null;

-- +goose Down
drop index concurrently if exists artifact_jobs_transcript_idx;
