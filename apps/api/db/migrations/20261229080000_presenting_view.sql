-- +goose Up
-- The part of a zoomed page the presenter looks at. Everyone who follows them sees it, and class videos draw it.
SET LOCAL lock_timeout = '500ms';

alter table sync_presenting_documents
    add column view_x integer check (view_x between 0 and 65535),
    add column view_y integer check (view_y between 0 and 65535),
    add constraint sync_presenting_documents_view_check check (num_nonnulls(view_x, view_y) in (0, 2));

-- A row without a zoom shows the whole page.
alter table recording_presented_files
    add column zoom integer check (zoom between 25 and 400),
    add column view_x integer check (view_x between 0 and 65535),
    add column view_y integer check (view_y between 0 and 65535),
    add constraint recording_presented_files_view_check check (num_nonnulls(view_x, view_y) in (0, 2));

-- +goose StatementBegin
create or replace function save_recording_presented_file(target_tenant_id uuid, target_episode_id uuid) returns void language plpgsql as $$
begin
    -- The insert below needs this row lock. Taking it first keeps every writer in one order.
    perform 1 from recordings recording
    where recording.tenant_id = target_tenant_id and recording.episode_id = target_episode_id
    order by recording.id
    for key share;
    perform pg_advisory_xact_lock(hashtextextended(concat_ws(':', 'recording-presented-files', target_tenant_id, target_episode_id), 0));
    insert into recording_presented_files (recording_id, revision, at_ms, document_id, page, started_at_ms, zoom, view_x, view_y)
    select recording.id, coalesce(saved.revision, 0) + 1,
        greatest(coalesce(saved.at_ms, 0), (extract(epoch from clock_timestamp()) * 1000)::bigint),
        shown.document_id, shown.page, shown.started_at_ms, shown.zoom, shown.view_x, shown.view_y
    from recordings recording
    join recording_pipelines pipeline on pipeline.recording_id = recording.id and pipeline.tenant_id = recording.tenant_id
    -- The Board shows the file that was presented last.
    left join lateral (
        select document.document_id, document.page, document.started_at_ms, document.zoom, document.view_x, document.view_y
        from sync_presenting_documents document
        where document.tenant_id = recording.tenant_id and document.space_id = recording.space_id
          and document.episode_id = recording.episode_id
        order by document.started_at_ms desc, document.position desc
        limit 1
    ) shown on true
    left join lateral (
        select last.revision, last.at_ms, last.document_id, last.page, last.started_at_ms, last.zoom, last.view_x, last.view_y
        from recording_presented_files last
        where last.recording_id = recording.id
        order by last.revision desc
        limit 1
    ) saved on true
    where recording.tenant_id = target_tenant_id and recording.episode_id = target_episode_id
      and pipeline.state in ('capture_leased', 'capturing_segmented') and pipeline.stop_requested_at is null
      and (shown.document_id, shown.page, shown.started_at_ms, shown.zoom, shown.view_x, shown.view_y)
          is distinct from (saved.document_id, saved.page, saved.started_at_ms, saved.zoom, saved.view_x, saved.view_y)
      -- Scrolling leaves room for page turns, so that a video never stays on the wrong page.
      and coalesce(saved.revision, 0) < case
          when (shown.document_id, shown.page, shown.started_at_ms)
              is distinct from (saved.document_id, saved.page, saved.started_at_ms) then 20000
          else 15000 end;
end;
$$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
create or replace function save_recording_presented_file(target_tenant_id uuid, target_episode_id uuid) returns void language plpgsql as $$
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
alter table recording_presented_files drop column zoom, drop column view_x, drop column view_y;
alter table sync_presenting_documents drop column view_x, drop column view_y;
