-- +goose Up
-- Every piece of a recording is one row here, and most rows stay for good. At the default of 20% dead rows, the claim
-- walks past tens of thousands of finished jobs in its index before Postgres clears them. At 2% it clears them about once a day.
-- This lock lets reads and writes go on.
SET LOCAL lock_timeout = '5s';
alter table transcription_cleanup_jobs set (autovacuum_vacuum_scale_factor = 0.02);

-- +goose Down
SET LOCAL lock_timeout = '5s';
alter table transcription_cleanup_jobs reset (autovacuum_vacuum_scale_factor);
