-- +goose Up
alter table recordings
    add column deleted_at timestamptz,
    add column deleted_by text check (deleted_by is null or octet_length(deleted_by) between 1 and 256);

alter table recordings
    add constraint recordings_deleted_state_check
    check ((status = 'deleted') = (deleted_at is not null) and (deleted_at is null) = (deleted_by is null)) not valid;

alter table recordings validate constraint recordings_deleted_state_check;

alter table webhook_endpoint_revisions drop constraint webhook_endpoint_revisions_event_types_check;
alter table webhook_endpoint_revisions add constraint webhook_endpoint_revisions_event_types_check check (
    cardinality(event_types) between 1 and 18
    and event_types <@ array[
        'space.created',
        'space.updated',
        'space.archived',
        'space.restored',
        'episode.started',
        'episode.ended',
        'participant.joined',
        'participant.left',
        'participant.focus_changed',
        'focus.completed',
        'recording.started',
        'recording.completed',
        'recording.failed',
        'recording.deleted',
        'transcript.started',
        'transcript.completed',
        'transcript.failed',
        'transcript.deleted'
    ]::text[]
);

alter table webhook_events drop constraint webhook_events_name_check;
alter table webhook_events add constraint webhook_events_name_check check (event_name in (
    'space.created',
    'space.updated',
    'space.archived',
    'space.restored',
    'episode.started',
    'episode.ended',
    'participant.joined',
    'participant.left',
    'participant.focus_changed',
    'focus.completed',
    'recording.started',
    'recording.completed',
    'recording.failed',
    'recording.deleted',
    'transcript.started',
    'transcript.completed',
    'transcript.failed',
    'transcript.deleted',
    'endpoint.test'
));


alter table transcription_cleanup_jobs drop constraint transcription_cleanup_jobs_kind_check;
alter table transcription_cleanup_jobs add constraint transcription_cleanup_jobs_kind_check check (
    object_kind in ('final_artifact', 'temp_result', 'source_manifest', 'source_chunk', 'recording_source', 'recording_delete')
);
alter table transcription_cleanup_jobs drop constraint transcription_cleanup_jobs_owner_check;
alter table transcription_cleanup_jobs add constraint transcription_cleanup_jobs_owner_check check (
    (object_kind in ('final_artifact', 'temp_result') and transcript_id is not null)
    or (object_kind in ('source_manifest', 'source_chunk', 'recording_source', 'recording_delete'))
);

-- +goose Down
-- +goose StatementBegin
do $$
begin
    if exists (select 1 from recordings where status = 'deleted' or deleted_at is not null or deleted_by is not null)
        or exists (select 1 from transcription_cleanup_jobs where object_kind = 'recording_delete')
        or exists (select 1 from webhook_events where event_name in ('recording.deleted', 'transcript.deleted'))
        or exists (select 1 from webhook_endpoint_revisions where event_types && array['recording.deleted', 'transcript.deleted']::text[]) then
        raise exception 'recording deletion is irreversible after deletion rows, events, subscriptions, or cleanup work exist';
    end if;
end $$;
-- +goose StatementEnd

alter table webhook_endpoint_revisions drop constraint webhook_endpoint_revisions_event_types_check;
alter table webhook_endpoint_revisions add constraint webhook_endpoint_revisions_event_types_check check (
    cardinality(event_types) between 1 and 16
    and event_types <@ array[
        'space.created',
        'space.updated',
        'space.archived',
        'space.restored',
        'episode.started',
        'episode.ended',
        'participant.joined',
        'participant.left',
        'participant.focus_changed',
        'focus.completed',
        'recording.started',
        'recording.completed',
        'recording.failed',
        'transcript.started',
        'transcript.completed',
        'transcript.failed'
    ]::text[]
);

alter table webhook_events drop constraint webhook_events_name_check;
alter table webhook_events add constraint webhook_events_name_check check (event_name in (
    'space.created',
    'space.updated',
    'space.archived',
    'space.restored',
    'episode.started',
    'episode.ended',
    'participant.joined',
    'participant.left',
    'participant.focus_changed',
    'focus.completed',
    'recording.started',
    'recording.completed',
    'recording.failed',
    'transcript.started',
    'transcript.completed',
    'transcript.failed',
    'endpoint.test'
));

delete from transcription_cleanup_jobs where object_kind = 'recording_delete';

alter table transcription_cleanup_jobs drop constraint transcription_cleanup_jobs_kind_check;
alter table transcription_cleanup_jobs add constraint transcription_cleanup_jobs_kind_check check (
    object_kind in ('final_artifact', 'temp_result', 'source_manifest', 'source_chunk', 'recording_source')
);
alter table transcription_cleanup_jobs drop constraint transcription_cleanup_jobs_owner_check;
alter table transcription_cleanup_jobs add constraint transcription_cleanup_jobs_owner_check check (
    (object_kind in ('final_artifact', 'temp_result') and transcript_id is not null)
    or (object_kind in ('source_manifest', 'source_chunk', 'recording_source'))
);

alter table recordings drop constraint recordings_deleted_state_check;
alter table recordings drop column deleted_at, drop column deleted_by;
