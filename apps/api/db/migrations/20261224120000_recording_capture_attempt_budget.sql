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
      and failure.failed_at > clock_timestamp() - interval '10 minutes'
      and not exists (
          select 1 from recording_capture_publication_failures uncounted
          where uncounted.job_id = failure.job_id and uncounted.attempt_count = failure.attempt_count
            and uncounted.fencing_generation = failure.fencing_generation);
$$;
-- +goose StatementEnd

-- The captures the fleet leaves alone, as in 20261223200000. A capture that retries slowly is held without a place until a
-- minute before its next attempt, so it blocks no other class of the node and a full node does not send it to the fleet early.
-- +goose StatementBegin
create or replace function recording_captures_held_colocated(grace_seconds integer)
returns setof uuid language sql stable as $$
    with recorder as (
        select worker.sfu_node, worker.ready_capacity - (
            select count(*) from recording_jobs leased
            where leased.kind = 'capture' and leased.state = 'leased' and leased.lease_owner = worker.worker_id::text) as free_slots
        from recording_colocated_capture_workers worker
        where grace_seconds > 0 and worker.state = 'active' and recording_colocated_worker_healthy(worker.sfu_node)
    ), waiting as (
        select job.id, job.recording_id, job.priority, job.created_at, job.available_at, job.attempt_count,
            job.tenant_id, job.episode_id, recorder.sfu_node, recorder.free_slots,
            job.attempt_count = 0 and episodes.config_snapshot->'artifact_policy'->'recording'->>'mode' = 'automatic' as needs_media,
            (pipeline.stop_requested_at is not null and not recording_capture_finishable(job.recording_id))
                or job.available_at > clock_timestamp() + interval '1 minute' as needs_no_slot
        from recorder
        join recording_jobs job on job.kind = 'capture' and job.state in ('pending', 'retryable_failure')
        join episodes on episodes.id = job.episode_id
            and episodes.config_snapshot->'media_plane_binding'->>'node' = recorder.sfu_node
        join recording_pipelines pipeline on pipeline.recording_id = job.recording_id
        where recorder.free_slots > 0 or job.available_at > clock_timestamp() + interval '1 minute'
    ), line as (
        select waiting.recording_id, waiting.free_slots, waiting.needs_no_slot,
            row_number() over (partition by waiting.sfu_node, waiting.needs_no_slot order by waiting.priority desc, waiting.created_at, waiting.id) as place
        from waiting
        left join lateral (
            select min(published.completed_at) as first_at from sync_publication_grant_reservations published
            where waiting.needs_media and published.tenant_id = waiting.tenant_id and published.episode_id = waiting.episode_id
              and published.status = 'confirmed' and published.control_revision is not null
        ) media on true
        where ((waiting.needs_media and media.first_at is null)
                or greatest(waiting.available_at, waiting.created_at, media.first_at) + grace_seconds * interval '1 second' > clock_timestamp())
          and (waiting.attempt_count = 0 or recording_capture_colocated_retry_open(waiting.id))
    )
    select line.recording_id from line where line.needs_no_slot or line.place <= line.free_slots
    union all
    select job.recording_id from recording_jobs job
    join recording_colocated_capture_workers worker on worker.worker_id::text = job.lease_owner
    where grace_seconds > 0 and job.kind = 'capture' and job.state = 'leased';
$$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
create or replace function recording_captures_held_colocated(grace_seconds integer)
returns setof uuid language sql stable as $$
    with recorder as (
        select worker.sfu_node, worker.ready_capacity - (
            select count(*) from recording_jobs leased
            where leased.kind = 'capture' and leased.state = 'leased' and leased.lease_owner = worker.worker_id::text) as free_slots
        from recording_colocated_capture_workers worker
        where grace_seconds > 0 and worker.state = 'active' and recording_colocated_worker_healthy(worker.sfu_node)
    ), waiting as (
        select job.id, job.recording_id, job.priority, job.created_at, job.available_at, job.attempt_count,
            job.tenant_id, job.episode_id, recorder.sfu_node, recorder.free_slots,
            job.attempt_count = 0 and episodes.config_snapshot->'artifact_policy'->'recording'->>'mode' = 'automatic' as needs_media,
            pipeline.stop_requested_at is not null and not recording_capture_completion_available(job.recording_id) as nothing_left
        from recorder
        join recording_jobs job on job.kind = 'capture' and job.state in ('pending', 'retryable_failure')
        join episodes on episodes.id = job.episode_id
            and episodes.config_snapshot->'media_plane_binding'->>'node' = recorder.sfu_node
        join recording_pipelines pipeline on pipeline.recording_id = job.recording_id
        where recorder.free_slots > 0
    ), line as (
        select waiting.recording_id, waiting.free_slots, waiting.nothing_left,
            row_number() over (partition by waiting.sfu_node, waiting.nothing_left order by waiting.priority desc, waiting.created_at, waiting.id) as place
        from waiting
        left join lateral (
            select min(published.completed_at) as first_at from sync_publication_grant_reservations published
            where waiting.needs_media and published.tenant_id = waiting.tenant_id and published.episode_id = waiting.episode_id
              and published.status = 'confirmed' and published.control_revision is not null
        ) media on true
        where ((waiting.needs_media and media.first_at is null)
                or greatest(waiting.available_at, waiting.created_at, media.first_at) + grace_seconds * interval '1 second' > clock_timestamp())
          and (waiting.attempt_count = 0 or recording_capture_colocated_retry_open(waiting.id))
    )
    select line.recording_id from line where line.nothing_left or line.place <= line.free_slots
    union all
    select job.recording_id from recording_jobs job
    join recording_colocated_capture_workers worker on worker.worker_id::text = job.lease_owner
    where grace_seconds > 0 and job.kind = 'capture' and job.state = 'leased';
$$;
-- +goose StatementEnd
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
