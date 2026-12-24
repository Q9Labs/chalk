-- +goose Up
-- How many attempts of a capture in a row stored no media, with the one that runs now. A gap bundle holds no media.
-- +goose StatementBegin
create function recording_capture_idle_attempts(target_job_id uuid)
returns integer language sql stable as $$
    select job.attempt_count - coalesce((
        select max(authority.attempt_count) from recording_job_attempt_authorities authority
        where authority.job_id = job.id and authority.fencing_generation = (
            select max(bundle.fencing_generation) from recording_bundles bundle
            where bundle.recording_id = job.recording_id and bundle.codec <> 'gap')
    ), 0)
    from recording_jobs job where job.id = target_job_id;
$$;
-- +goose StatementEnd

-- When a capture tries again after its limit of attempts in a row that stored no media: five minutes from now, until the
-- class ends. Null for a capture that retries at its usual pace.
-- +goose StatementBegin
create function recording_capture_slow_retry_at(target_job_id uuid)
returns timestamptz language sql stable as $$
    select now() + interval '5 minutes'
    from recording_jobs job
    join recording_pipelines pipeline on pipeline.recording_id = job.recording_id
    where job.id = target_job_id and job.kind = 'capture' and pipeline.stop_requested_at is null
      and recording_capture_idle_attempts(job.id) >= job.attempt_limit;
$$;
-- +goose StatementEnd

-- The epoch a stopped capture is finished under. A recorder asks for its epoch's key when it stores its first piece, so an
-- attempt that stored nothing leaves the newest epoch without one, and a finished recording can only be opened with the
-- key of its epoch. The newest epoch with a key then holds the newest piece. It may not be older than the epoch whose
-- presentation the recording starts from.
-- +goose StatementBegin
create function recording_capture_finish_epoch(target_recording_id uuid)
returns bigint language sql stable as $$
    select max(key.capture_epoch)
    from recording_pipelines pipeline
    join recording_data_keys key on key.recording_id = pipeline.recording_id and key.capture_epoch <= pipeline.capture_epoch
    where pipeline.recording_id = target_recording_id
      and (key.capture_epoch = pipeline.capture_epoch or key.capture_epoch >= (
          select min(source.capture_epoch) from recording_presentation_sources source
          where source.recording_id = pipeline.recording_id));
$$;
-- +goose StatementEnd

-- True when a stopped capture can be finished: recording_capture_completion_available, or an older epoch has the key.
-- The earlier function stays as it is, because an earlier release reads it and finishes a capture only under its newest
-- epoch.
-- +goose StatementBegin
create function recording_capture_finishable(target_recording_id uuid)
returns boolean language sql stable as $$
    select recording_capture_completion_available(target_recording_id) or exists (
        select 1 from recording_pipelines pipeline
        join sync_recordings recording on recording.recording_id = pipeline.recording_id
            and recording.tenant_id = pipeline.tenant_id
        where pipeline.recording_id = target_recording_id
          and pipeline.stop_requested_at is not null
          and pipeline.capture_ready_at is not null
          and recording_capture_salvage_deadline(target_recording_id) > clock_timestamp()
          and exists (select 1 from recording_bundles bundle where bundle.recording_id = pipeline.recording_id)
          and recording_capture_finish_epoch(target_recording_id) is not null
    );
$$;
-- +goose StatementEnd

-- True while the worker beside the call's node may take another attempt of the capture: fewer than three of its attempts
-- failed in the last ten minutes. Three failures close together mean the node is the problem, so the fleet takes the next
-- attempt. Failures spread over a long class do not, and staying costs seconds where moving costs minutes.
-- +goose StatementBegin
create or replace function recording_capture_colocated_retry_open(target_job_id uuid)
returns boolean language sql stable as $$
    select count(*) < 3
    from recording_job_attempt_failures failure
    join recording_jobs job on job.id = failure.job_id
    join episodes on episodes.id = job.episode_id
    join recording_colocated_capture_workers worker on worker.worker_id::text = failure.lease_owner
        and worker.sfu_node = episodes.config_snapshot->'media_plane_binding'->>'node'
    where failure.job_id = target_job_id
      and failure.failed_at > clock_timestamp() - interval '10 minutes';
$$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
create or replace function recording_capture_colocated_retry_open(target_job_id uuid)
returns boolean language sql stable as $$
    select recording_capture_colocated_attempts(target_job_id) < 3;
$$;
-- +goose StatementEnd
drop function recording_capture_finishable(uuid);
drop function recording_capture_finish_epoch(uuid);
drop function recording_capture_slow_retry_at(uuid);
drop function recording_capture_idle_attempts(uuid);
