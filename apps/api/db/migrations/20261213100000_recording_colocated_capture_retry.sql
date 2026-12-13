-- +goose Up
-- The colocated worker retries a capture it failed, up to three attempts in all, before the fleet
-- takes the job. Its node already holds the call, so a retry there starts in seconds while a fleet
-- Droplet takes minutes, and with the fleet gone a failed attempt would otherwise wait forever.
-- Earlier releases keep reading recording_capture_colocated and recording_capture_colocated_attempted,
-- which stay as they are, so rolling the API back restores the old placement exactly.

-- +goose StatementBegin
create function recording_capture_colocated_attempts(target_job_id uuid)
returns integer language sql stable as $$
    select count(*)::integer
    from recording_job_attempt_authorities authority
    join recording_colocated_capture_workers worker on worker.worker_id::text = authority.lease_owner
    where authority.job_id = target_job_id and authority.kind = 'capture';
$$;
-- +goose StatementEnd

-- True while the colocated worker may take another attempt of the capture job: fewer than three
-- attempts ran on one. The bound leaves the job's later attempts to the fleet, so a worker that
-- reports ready but cannot capture cannot spend all of them.
-- +goose StatementBegin
create function recording_capture_colocated_retry_open(target_job_id uuid)
returns boolean language sql stable as $$
    select recording_capture_colocated_attempts(target_job_id) < 3;
$$;
-- +goose StatementEnd

-- True while the Recording's capture is the colocated worker's: leased by one, or waiting no
-- longer than the grace past its retry time for the healthy one beside the Episode's own-SFU node,
-- while that worker may still retry it. After the grace, when that worker is not healthy, or once
-- its attempts are spent, the fleet may claim the job and its demand counts again. Only a Chalk SFU
-- binding names a node, and only Chalk SFU nodes have workers, so the node alone finds the worker.
-- +goose StatementBegin
create function recording_capture_held_colocated(target_recording_id uuid, grace_seconds integer)
returns boolean language sql stable as $$
    select grace_seconds > 0 and exists (
        select 1 from recording_jobs job
        join episodes on episodes.id = job.episode_id
        where job.recording_id = target_recording_id and job.kind = 'capture'
          and (
              (job.state = 'leased' and exists (
                  select 1 from recording_colocated_capture_workers worker where worker.worker_id::text = job.lease_owner))
              or (job.state in ('pending', 'retryable_failure')
                  and job.available_at + grace_seconds * interval '1 second' > clock_timestamp()
                  and recording_capture_colocated_retry_open(job.id)
                  and recording_colocated_worker_healthy(episodes.config_snapshot->'media_plane_binding'->>'node'))
          )
    );
$$;
-- +goose StatementEnd

-- +goose Down
drop function recording_capture_held_colocated(uuid, integer);
drop function recording_capture_colocated_retry_open(uuid);
drop function recording_capture_colocated_attempts(uuid);
