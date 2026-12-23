-- +goose Up
-- A recording whose capture was completed while the API or its database failed ended as failed after four tries, about
-- eleven minutes, with every piece of it stored. Such a try no longer counts: completion is retried for a day after the
-- stop. The limits stay for completions that fail for a reason of their own.

-- recording_capture_publication_failures now lists every attempt that failed for a reason outside the capture, not only
-- the ones that could not publish the stop.
comment on table recording_capture_publication_failures is
    'Attempts that failed for a reason outside the capture and count toward no attempt limit.';

-- A day covers a fault that starts in the evening and is fixed the next working day. The pieces are kept far longer.
-- +goose StatementBegin
create function recording_capture_completion_retry_open(target_recording_id uuid)
returns boolean language sql stable as $$
    select exists (
        select 1 from recording_pipelines pipeline
        where pipeline.recording_id = target_recording_id
          and pipeline.stop_requested_at + interval '24 hours' > clock_timestamp()
    );
$$;
-- +goose StatementEnd

-- An attempt that does not count leaves the capture beside its call server, so retrying for a day starts no fleet machine.
-- +goose StatementBegin
create or replace function recording_capture_colocated_attempts(target_job_id uuid)
returns integer language sql stable as $$
    select count(*)::integer
    from recording_job_attempt_authorities authority
    join recording_colocated_capture_workers worker on worker.worker_id::text = authority.lease_owner
    where authority.job_id = target_job_id and authority.kind = 'capture'
      and not exists (
          select 1 from recording_capture_publication_failures failure
          where failure.job_id = authority.job_id and failure.attempt_count = authority.attempt_count
            and failure.fencing_generation = authority.fencing_generation
      );
$$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
create or replace function recording_capture_colocated_attempts(target_job_id uuid)
returns integer language sql stable as $$
    select count(*)::integer
    from recording_job_attempt_authorities authority
    join recording_colocated_capture_workers worker on worker.worker_id::text = authority.lease_owner
    where authority.job_id = target_job_id and authority.kind = 'capture';
$$;
-- +goose StatementEnd
drop function recording_capture_completion_retry_open(uuid);
comment on table recording_capture_publication_failures is null;
