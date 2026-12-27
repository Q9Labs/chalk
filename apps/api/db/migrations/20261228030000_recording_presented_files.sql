-- +goose Up
-- Class videos draw the page of a presented file. Sync keeps only the page that is up now, so the page turns are kept
-- here while a Recording captures, and frozen with its presentation. Both triggers wait for commit: they then take their
-- lock last and cannot deadlock with the rows Sync and the API lock on the way.
SET LOCAL lock_timeout = '500ms';

create table recording_presented_files (
    recording_id uuid not null references recordings(id) on delete cascade,
    revision integer not null check (revision between 1 and 20000),
    at_ms bigint not null check (at_ms >= 0),
    -- No document means that no file was up.
    document_id uuid,
    page integer,
    started_at_ms bigint,
    primary key (recording_id, revision),
    check (num_nonnulls(document_id, page, started_at_ms) in (0, 3))
);

-- +goose StatementBegin
create function save_recording_presented_file(target_tenant_id uuid, target_episode_id uuid) returns void language plpgsql as $$
begin
    -- The insert below needs this row lock. Taking it first keeps every writer in one order.
    perform 1 from recordings recording
    where recording.tenant_id = target_tenant_id and recording.episode_id = target_episode_id
    order by recording.id
    for key share;
    perform pg_advisory_xact_lock(hashtextextended(concat_ws(':', 'recording-presented-files', target_tenant_id, target_episode_id), 0));
    insert into recording_presented_files (recording_id, revision, at_ms, document_id, page, started_at_ms)
    select recording.id, coalesce(saved.revision, 0) + 1,
        greatest(coalesce(saved.at_ms, 0), (extract(epoch from clock_timestamp()) * 1000)::bigint),
        shown.document_id, shown.page, shown.started_at_ms
    from recordings recording
    join recording_pipelines pipeline on pipeline.recording_id = recording.id and pipeline.tenant_id = recording.tenant_id
    -- The Board shows the file that was presented last.
    left join lateral (
        select document.document_id, document.page, document.started_at_ms
        from sync_presenting_documents document
        where document.tenant_id = recording.tenant_id and document.space_id = recording.space_id
          and document.episode_id = recording.episode_id
        order by document.started_at_ms desc, document.position desc
        limit 1
    ) shown on true
    left join lateral (
        select last.revision, last.at_ms, last.document_id, last.page, last.started_at_ms
        from recording_presented_files last
        where last.recording_id = recording.id
        order by last.revision desc
        limit 1
    ) saved on true
    where recording.tenant_id = target_tenant_id and recording.episode_id = target_episode_id
      and pipeline.state in ('capture_leased', 'capturing_segmented') and pipeline.stop_requested_at is null
      and (shown.document_id, shown.page, shown.started_at_ms)
          is distinct from (saved.document_id, saved.page, saved.started_at_ms)
      and coalesce(saved.revision, 0) < 20000;
end;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
create function recording_presented_file_changed() returns trigger language plpgsql as $$
begin
    if tg_op = 'DELETE' then
        perform save_recording_presented_file(old.tenant_id, old.episode_id);
    else
        perform save_recording_presented_file(new.tenant_id, new.episode_id);
    end if;
    return null;
end;
$$;
-- +goose StatementEnd

create constraint trigger recording_presented_file_changed
    after insert or update or delete on sync_presenting_documents
    deferrable initially deferred
    for each row execute function recording_presented_file_changed();

-- +goose StatementBegin
create function recording_presented_files_follow_capture() returns trigger language plpgsql as $$
declare
    captured_episode_id uuid;
begin
    select recording.episode_id into captured_episode_id
    from recordings recording
    where recording.id = new.recording_id and recording.tenant_id = new.tenant_id;
    -- A file can be up before capture begins, or change while a lost capture waits for its next attempt.
    perform save_recording_presented_file(new.tenant_id, captured_episode_id);
    -- The presentation was frozen before capture completed.
    if new.capture_completed_at is not null then
        delete from recording_presented_files where recording_id = new.recording_id;
    end if;
    return null;
end;
$$;
-- +goose StatementEnd

create constraint trigger recording_presented_files_follow_capture
    after update on recording_pipelines
    deferrable initially deferred
    for each row when (
        (new.state = 'capture_leased' and old.state is distinct from new.state)
        or (new.capture_completed_at is not null and old.capture_completed_at is null)
    ) execute function recording_presented_files_follow_capture();

alter table recording_presentation_assets
    drop constraint recording_presentation_assets_asset_kind_check;
alter table recording_presentation_assets
    add constraint recording_presentation_assets_asset_kind_check
        check (asset_kind in ('logo', 'avatar', 'chat_attachment', 'whiteboard_state', 'whiteboard_file', 'font', 'screen_annotation', 'presented_files', 'presented_page'));

-- +goose Down
drop trigger recording_presented_files_follow_capture on recording_pipelines;
drop trigger recording_presented_file_changed on sync_presenting_documents;
drop function recording_presented_files_follow_capture();
drop function recording_presented_file_changed();
drop function save_recording_presented_file(uuid, uuid);
drop table recording_presented_files;
-- Do not invalidate or delete already-frozen recording assets on rollback.
alter table recording_presentation_assets
    drop constraint recording_presentation_assets_asset_kind_check,
    add constraint recording_presentation_assets_asset_kind_check
        check (asset_kind in ('logo', 'avatar', 'chat_attachment', 'whiteboard_state', 'whiteboard_file', 'font', 'screen_annotation')) not valid;
