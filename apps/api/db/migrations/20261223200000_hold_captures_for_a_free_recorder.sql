-- +goose Up
-- A waiting capture belongs to the recorder beside its call server only while that recorder has a slot free for it.
-- The time it is left there runs from when the capture could first be claimed. Every capture is available from the
-- epoch, so the old rule never held a first attempt, and a fleet machine could take a class its own server had room for.
-- Earlier releases keep reading recording_capture_held_colocated, which stays as it is, so rolling the API back restores
-- the old placement exactly.

-- The captures the fleet leaves alone: those a recorder beside a call server has leased, and per call server at most
-- as many waiting ones as it has free slots, first asked first. A waiting one is held
--   while the recorder is healthy and may still retry it, and
--   until the grace has passed since it could be claimed. An automatic recording can be claimed once somebody's media is
--   confirmed, and is held without a limit before that.
-- A class that is over with nothing kept to finish takes no slot. It is still left out of what the fleet is asked for,
-- because nobody can claim it and maintenance ends it.
-- Only a Chalk SFU binding names a node, and only Chalk SFU nodes have recorders, so the node alone finds the recorder.
-- One call answers for every capture, so a claim or a demand read ranks the line once.
-- +goose StatementBegin
create function recording_captures_held_colocated(grace_seconds integer)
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

-- +goose Down
drop function recording_captures_held_colocated(integer);
