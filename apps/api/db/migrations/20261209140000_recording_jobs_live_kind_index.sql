-- +goose NO TRANSACTION
-- +goose Up
-- GetRecordingFleetDemand counts the live jobs of a kind. With no index on state it read every job of that kind ever
-- created (about 3,700 rows for capture in production) on each call, and the recorder fleet controller's demand
-- long-poll repeats it every 2 s per role, about 4,600 rows a second with nothing queued. Only live jobs enter this
-- index, so an idle fleet reads none.
create index concurrently if not exists recording_jobs_live_kind_idx on recording_jobs (kind)
    where state in ('pending', 'retryable_failure', 'leased');

-- +goose Down
drop index concurrently if exists recording_jobs_live_kind_idx;
