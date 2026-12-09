-- +goose Up
-- The API's capture plan wait (/internal/v1/recorder/plans/wait) sleeps on NOTIFY chalk_capture_plan instead of
-- rebuilding the plan every 100 ms (CapturePlanWake in apps/api/internal/adapters/postgres). Every table
-- GetRecordingCapturePlanSource reads, plus the plans themselves, notifies on commit, keyed by the Episode;
-- recording_pipelines has no Episode column, so it sends its Recording. The API and Sync both write these tables,
-- so the triggers carry the wake for every writer. NOTIFY drops a repeated payload within one transaction.
-- recording_job_attempt_authorities is immutable and written before its worker's first wait, so it needs none.
SET LOCAL lock_timeout = '5s';
-- +goose StatementBegin
create function notify_capture_plan_source() returns trigger
language plpgsql as $$
declare
    changed record;
begin
    if tg_op = 'DELETE' then
        changed := old;
    else
        changed := new;
    end if;
    if tg_table_name = 'recording_pipelines' then
        perform pg_notify('chalk_capture_plan', changed.recording_id::text);
    else
        perform pg_notify('chalk_capture_plan', changed.episode_id::text);
    end if;
    return null;
end;
$$;
-- +goose StatementEnd

create trigger recording_pipelines_notify_capture_plan
after insert or update or delete on recording_pipelines
for each row execute function notify_capture_plan_source();

create trigger recording_reservations_notify_capture_plan
after insert or update or delete on recording_reservations
for each row execute function notify_capture_plan_source();

create trigger recording_jobs_notify_capture_plan
after insert or update or delete on recording_jobs
for each row execute function notify_capture_plan_source();

create trigger recording_capture_plans_notify_capture_plan
after insert on recording_capture_plans
for each row execute function notify_capture_plan_source();

create trigger recording_capture_retired_publications_notify_capture_plan
after insert or update or delete on recording_capture_retired_publications
for each row execute function notify_capture_plan_source();

create trigger sync_episode_control_notify_capture_plan
after insert or update or delete on sync_episode_control
for each row execute function notify_capture_plan_source();

create trigger participants_notify_capture_plan
after insert or update or delete on participants
for each row execute function notify_capture_plan_source();

create trigger provider_operation_observations_notify_capture_plan
after insert or update or delete on provider_operation_observations
for each row execute function notify_capture_plan_source();

create trigger sync_publication_fences_notify_capture_plan
after insert or update or delete on sync_publication_fences
for each row execute function notify_capture_plan_source();

create trigger sync_media_pauses_notify_capture_plan
after insert or update or delete on sync_media_pauses
for each row execute function notify_capture_plan_source();

-- +goose Down
SET LOCAL lock_timeout = '5s';
drop trigger sync_media_pauses_notify_capture_plan on sync_media_pauses;
drop trigger sync_publication_fences_notify_capture_plan on sync_publication_fences;
drop trigger provider_operation_observations_notify_capture_plan on provider_operation_observations;
drop trigger participants_notify_capture_plan on participants;
drop trigger sync_episode_control_notify_capture_plan on sync_episode_control;
drop trigger recording_capture_retired_publications_notify_capture_plan on recording_capture_retired_publications;
drop trigger recording_capture_plans_notify_capture_plan on recording_capture_plans;
drop trigger recording_jobs_notify_capture_plan on recording_jobs;
drop trigger recording_reservations_notify_capture_plan on recording_reservations;
drop trigger recording_pipelines_notify_capture_plan on recording_pipelines;
drop function notify_capture_plan_source();
