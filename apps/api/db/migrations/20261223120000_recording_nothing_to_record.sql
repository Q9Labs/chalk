-- +goose Up
-- In the week to 22 December 2026 the API called 33 Recordings failed, and in 29 of them nobody had a microphone, camera
-- or screen on. They stay 'failed', since there is no video, but with a code of their own, so a person or a program can
-- tell an empty call from a lost one.
set local lock_timeout = '5s';

-- True when nobody in the Recording's Episode ever had a microphone, camera or screen on: no capture plan held a
-- track, and any microphone or camera published was muted within ten seconds, which is somebody joining with it off.
-- One left on longer, muted later in the call, or refused when somebody turned it on answers false, so a capture that
-- lost media is never called empty. So does a Recording that failed while its call goes on: somebody can still unmute.
-- +goose StatementBegin
create function recording_had_nothing_live(target_recording_id uuid) returns boolean language sql stable as $$
    with joined_muted as (
        select published.reservation_id, pauses.publication_id from recordings
        join sync_publication_grant_reservations published
            on published.tenant_id = recordings.tenant_id and published.episode_id = recordings.episode_id
        join sync_media_pauses pauses
            on pauses.tenant_id = published.tenant_id and pauses.episode_id = published.episode_id
            and pauses.participant_id = published.participant_id
            and pauses.participant_generation = published.participant_generation and pauses.source = published.source
        where recordings.id = target_recording_id and published.status = 'confirmed' and published.source <> 'screen'
            and pauses.created_at < published.completed_at + interval '10 seconds'
    )
    select exists (
        select 1 from recording_pipelines pipelines
        join recordings on recordings.id = pipelines.recording_id
        join episodes on episodes.tenant_id = recordings.tenant_id and episodes.id = recordings.episode_id
        where pipelines.recording_id = target_recording_id
            and (pipelines.stop_requested_at is not null or episodes.status <> 'active')
    ) and not exists (
        select 1 from recording_jobs jobs
        join recording_capture_plans plans on plans.job_id = jobs.id
        where jobs.recording_id = target_recording_id
            and convert_from(plans.plan_bytes, 'UTF8')::jsonb -> 'tracks' <> '[]'::jsonb
    ) and not exists (
        select 1 from recordings
        join provider_operation_observations observations
            on observations.tenant_id = recordings.tenant_id and observations.episode_id = recordings.episode_id
        cross join lateral jsonb_array_elements(observations.publications) live
        where recordings.id = target_recording_id
            and live ->> 'enabled' = 'true' and live ->> 'publication_id' is not null
            and not exists (select 1 from joined_muted where joined_muted.publication_id = live ->> 'publication_id')
    ) and not exists (
        select 1 from recordings
        join sync_publication_grant_reservations published
            on published.tenant_id = recordings.tenant_id and published.episode_id = recordings.episode_id
        where recordings.id = target_recording_id
            and not exists (select 1 from joined_muted where joined_muted.reservation_id = published.reservation_id)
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

update recordings set failure_code = 'nothing_to_record'
from recording_pipelines pipelines
where pipelines.recording_id = recordings.id and pipelines.capture_completed_at is null
    and recordings.status = 'failed' and recording_had_nothing_live(recordings.id);

-- +goose Down
-- +goose StatementBegin
create or replace function recording_sync_failed_status() returns trigger language plpgsql as $$
declare
    failed_code text;
begin
    if new.state = 'terminal_failure' then
        update recordings
        set status = 'failed', failed_at = now(), updated_at = now(),
            failure_code = coalesce(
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
update recordings set failure_code = coalesce(
    (select jobs.error_code from recording_jobs jobs
     where jobs.recording_id = recordings.id and jobs.kind = 'capture' and jobs.state = 'terminal_failure'),
    'capture_reservation_expired')
where failure_code = 'nothing_to_record';
drop function recording_had_nothing_live(uuid);
