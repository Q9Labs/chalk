-- +goose Up
-- A recorder's request for work waits in the API for NOTIFY chalk_recording_job instead of asking again every 250 ms
-- (CapturePlanWake in apps/api/internal/adapters/postgres listens). The payload is the job's kind. The trigger carries
-- the wake for every writer that queues, requeues or reschedules a job, and stays quiet for heartbeats and results.
SET LOCAL lock_timeout = '5s';
-- +goose StatementBegin
create function notify_recording_job() returns trigger
language plpgsql as $$
begin
    perform pg_notify('chalk_recording_job', new.kind);
    return null;
end;
$$;
-- +goose StatementEnd

create trigger recording_jobs_notify_recording_job
after insert or update on recording_jobs
for each row when (new.state = 'pending') execute function notify_recording_job();

-- +goose Down
SET LOCAL lock_timeout = '5s';
drop trigger recording_jobs_notify_recording_job on recording_jobs;
drop function notify_recording_job();
