-- +goose Up
-- A class that asks for a recording while every recorder is busy now waits for one instead of being refused, so the
-- count of running and waiting recordings needs room far above the classes that ever ran at once. Both checks only
-- loosen, and the previous API keeps its own lower limits, so it stays compatible.
set local lock_timeout = '5s';
alter table recording_capacity drop constraint recording_capacity_reserved_episodes_check;
alter table recording_capacity add constraint recording_capacity_reserved_episodes_check
    check (reserved_episodes between 0 and 60);
alter table recording_capacity drop constraint recording_capacity_reserved_participants_check1;
alter table recording_capacity add constraint recording_capacity_reserved_participants_check1
    check (reserved_participants between 0 and 600);

-- True when the class ran out before a recorder took its recording: nobody ever claimed the capture, though it could be
-- claimed. An automatic recording can be claimed only once somebody's media is confirmed.
-- +goose StatementBegin
create function recording_had_no_recorder(target_recording_id uuid) returns boolean language sql stable as $$
    select exists (
        select 1 from recording_jobs jobs
        join episodes on episodes.id = jobs.episode_id
        where jobs.recording_id = target_recording_id and jobs.kind = 'capture' and jobs.attempt_count = 0
          and (episodes.config_snapshot->'artifact_policy'->'recording'->>'mode' is distinct from 'automatic' or exists (
              select 1 from sync_publication_grant_reservations published
              where published.tenant_id = jobs.tenant_id and published.episode_id = jobs.episode_id
                and published.status = 'confirmed' and published.control_revision is not null))
    );
$$;
-- +goose StatementEnd

-- +goose StatementBegin
create or replace function recording_sync_failed_status() returns trigger language plpgsql as $$
declare
    failed_code text;
begin
    if new.state = 'terminal_failure' then
        update recordings
        set status = 'failed', failed_at = now(), updated_at = now(),
            failure_code = coalesce(
                case when new.capture_completed_at is null and recording_had_nothing_live(new.recording_id) then 'nothing_to_record' end,
                case when recording_had_no_recorder(new.recording_id) then 'no_recorder_free' end,
                (select jobs.error_code from recording_jobs jobs
                 where jobs.recording_id = new.recording_id and jobs.state = 'terminal_failure'
                   and jobs.kind <> 'transcription' and jobs.error_code is not null
                 order by jobs.terminal_at desc nulls last, jobs.updated_at desc limit 1),
                case when old.state in ('requested', 'reserved') then 'capture_reservation_expired' end,
                'recording_failed')
        where id = new.recording_id and status in ('pending', 'processing')
        returning failure_code into failed_code;
        if failed_code is not null then
            -- The Episode's own timeline shows the failure next to the claim that started the work.
            insert into observability_journey_events (
                event_id, journey_id, sequence, occurred_at, name, phase, state,
                origin_kind, first_observed_layer, upstream_visibility, parent_event_id, trace_id, span_id, attributes
            )
            select gen_random_uuid(), journey.journey_id,
                coalesce((select max(events.sequence) + 1 from observability_journey_events events
                          where events.journey_id = journey.journey_id), 0),
                now(), 'recording.failed', 'recording_failure', 'failed', 'server', 'api', 'visible',
                journey.parent_event_id, journey.trace_id, journey.span_id,
                jsonb_build_object('recording_id', new.recording_id, 'failure_code', failed_code)
            from (
                select coalesce(start_operation.journey_id, new.recording_id) as journey_id,
                    start_operation.parent_journey_event_id as parent_event_id,
                    start_operation.producing_trace_id as trace_id, start_operation.producing_span_id as span_id
                from recordings
                left join sync_recordings recording on recording.recording_id = recordings.id
                left join sync_external_operations start_operation
                    on start_operation.external_operation_id = recording.start_external_operation_id
                    and start_operation.recording_id = recordings.id and start_operation.operation_name = 'start_recording'
                where recordings.id = new.recording_id
            ) journey;
        end if;
    elsif old.state = 'terminal_failure' then
        -- A retry reopened the pipeline: the Recording is in flight again, not failed.
        update recordings
        set status = 'pending', failed_at = null, failure_code = null, updated_at = now()
        where id = new.recording_id and status = 'failed';
    end if;
    return null;
end;
$$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
do $$
begin
    lock table recording_capacity in access exclusive mode;
    if exists (select 1 from recording_capacity where reserved_episodes > 20 or reserved_participants > 200) then
        raise exception 'Cannot restore the caps of 20 recordings and 200 participants: recording_capacity holds more; drain reservations first';
    end if;
    alter table recording_capacity drop constraint recording_capacity_reserved_episodes_check;
    alter table recording_capacity add constraint recording_capacity_reserved_episodes_check
        check (reserved_episodes between 0 and 20);
    alter table recording_capacity drop constraint recording_capacity_reserved_participants_check1;
    alter table recording_capacity add constraint recording_capacity_reserved_participants_check1
        check (reserved_participants between 0 and 200);
end $$;
-- +goose StatementEnd
-- +goose StatementBegin
create or replace function recording_sync_failed_status() returns trigger language plpgsql as $$
declare
    failed_code text;
begin
    if new.state = 'terminal_failure' then
        update recordings
        set status = 'failed', failed_at = now(), updated_at = now(),
            failure_code = coalesce(
                case when new.capture_completed_at is null and recording_had_nothing_live(new.recording_id) then 'nothing_to_record' end,
                (select jobs.error_code from recording_jobs jobs
                 where jobs.recording_id = new.recording_id and jobs.state = 'terminal_failure'
                   and jobs.kind <> 'transcription' and jobs.error_code is not null
                 order by jobs.terminal_at desc nulls last, jobs.updated_at desc limit 1),
                case when old.state in ('requested', 'reserved') then 'capture_reservation_expired' end,
                'recording_failed')
        where id = new.recording_id and status in ('pending', 'processing')
        returning failure_code into failed_code;
        if failed_code is not null then
            -- The Episode's own timeline shows the failure next to the claim that started the work.
            insert into observability_journey_events (
                event_id, journey_id, sequence, occurred_at, name, phase, state,
                origin_kind, first_observed_layer, upstream_visibility, parent_event_id, trace_id, span_id, attributes
            )
            select gen_random_uuid(), journey.journey_id,
                coalesce((select max(events.sequence) + 1 from observability_journey_events events
                          where events.journey_id = journey.journey_id), 0),
                now(), 'recording.failed', 'recording_failure', 'failed', 'server', 'api', 'visible',
                journey.parent_event_id, journey.trace_id, journey.span_id,
                jsonb_build_object('recording_id', new.recording_id, 'failure_code', failed_code)
            from (
                select coalesce(start_operation.journey_id, new.recording_id) as journey_id,
                    start_operation.parent_journey_event_id as parent_event_id,
                    start_operation.producing_trace_id as trace_id, start_operation.producing_span_id as span_id
                from recordings
                left join sync_recordings recording on recording.recording_id = recordings.id
                left join sync_external_operations start_operation
                    on start_operation.external_operation_id = recording.start_external_operation_id
                    and start_operation.recording_id = recordings.id and start_operation.operation_name = 'start_recording'
                where recordings.id = new.recording_id
            ) journey;
        end if;
    elsif old.state = 'terminal_failure' then
        -- A retry reopened the pipeline: the Recording is in flight again, not failed.
        update recordings
        set status = 'pending', failed_at = null, failure_code = null, updated_at = now()
        where id = new.recording_id and status = 'failed';
    end if;
    return null;
end;
$$;
-- +goose StatementEnd
drop function recording_had_no_recorder(uuid);
