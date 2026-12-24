-- +goose Up
-- The attempts that count against a job's limit. A capture's count starts again after each attempt that stored media, so
-- a long class with many short faults keeps recording, and only attempts in a row that store nothing use up the limit. A
-- gap bundle holds no media. Every other job counts all its attempts.
-- +goose StatementBegin
create function recording_job_spent_attempts(target_job_id uuid)
returns integer language sql stable as $$
    select greatest(job.attempt_count - case when job.kind = 'capture' then coalesce((
        select max(authority.attempt_count) from recording_job_attempt_authorities authority
        where authority.job_id = job.id and authority.fencing_generation = (
            select max(bundle.fencing_generation) from recording_bundles bundle
            where bundle.recording_id = job.recording_id and bundle.codec <> 'gap')
    ), 0) else 0 end, 0)
    from recording_jobs job where job.id = target_job_id;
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

-- True when a capture stored media that can be finished into a recording.
-- +goose StatementBegin
create function recording_capture_media_stored(target_recording_id uuid)
returns boolean language sql stable as $$
    select exists (
        select 1 from recording_pipelines pipeline
        where pipeline.recording_id = target_recording_id
          and pipeline.capture_ready_at is not null
          and exists (select 1 from recording_bundles bundle
                      where bundle.recording_id = pipeline.recording_id and bundle.codec <> 'gap')
          and recording_capture_finish_epoch(pipeline.recording_id) is not null
    );
$$;
-- +goose StatementEnd

-- A capture that is out of attempts with media stored waits for the class to end and is then finished from what it has.
-- Null for a capture that does not wait. The stop makes the capture available, so the time only has to lie after the end of
-- any class, which lasts a week at most.
-- +goose StatementBegin
create function recording_capture_waits_until(target_job_id uuid)
returns timestamptz language sql stable as $$
    select reservation.ends_at + interval '7 days'
    from recording_jobs job
    join recording_pipelines pipeline on pipeline.recording_id = job.recording_id
    join recording_reservations reservation on reservation.id = pipeline.reservation_id
    where job.id = target_job_id and job.kind = 'capture' and pipeline.stop_requested_at is null
      and recording_job_spent_attempts(job.id) >= job.attempt_limit
      and recording_capture_media_stored(job.recording_id);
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

-- +goose Down
drop function recording_capture_finishable(uuid);
drop function recording_capture_waits_until(uuid);
drop function recording_capture_media_stored(uuid);
drop function recording_capture_finish_epoch(uuid);
drop function recording_job_spent_attempts(uuid);
