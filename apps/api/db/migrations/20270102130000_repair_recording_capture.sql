-- +goose Up
-- A class video stopped keeping things at its limits without a word. Each limit now leaves one miss per Recording, and one
-- note at 80 % of it. The API reports every miss and, while the Recording captures, saves again what can be saved.
SET LOCAL lock_timeout = '500ms';

alter table recording_capture_misses
    add column reported_at timestamptz,
    add column repaired_at timestamptz;
alter table recording_capture_misses
    drop constraint recording_capture_misses_source_check;
alter table recording_capture_misses
    add constraint recording_capture_misses_source_check check (source in ('presented_file', 'page_marks', 'card',
        'scroll', 'moments', 'moment_bytes', 'pointer_bytes', 'moment_size', 'video_assets'));
-- Two changes cannot wait for each other here: a limit is only noted by the one whose turn it is to save.
create unique index recording_capture_misses_limit_idx on recording_capture_misses (recording_id, source, error_code)
    where error_code in ('limit', 'near_limit');
create index recording_capture_misses_unreported_idx on recording_capture_misses (id) where reported_at is null;

-- +goose StatementBegin
create function note_recording_limit(limited_tenant_id uuid, limited_recording_id uuid, limited_source text, used bigint, maximum bigint)
returns void language sql as $$
    insert into recording_capture_misses (tenant_id, recording_id, source, error_code)
    select limited_tenant_id, limited_recording_id, limited_source, case when used > maximum then 'limit' else 'near_limit' end
    where used >= maximum * 0.8
    on conflict (recording_id, source, error_code) where error_code in ('limit', 'near_limit') do nothing;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
create or replace function save_recording_presented_file(target_tenant_id uuid, target_episode_id uuid) returns void language plpgsql as $$
declare
    change record;
    most integer;
begin
    -- The insert below needs this row lock. Taking it first keeps every writer in one order.
    perform 1 from recordings recording
    where recording.tenant_id = target_tenant_id and recording.episode_id = target_episode_id
    order by recording.id
    for key share;
    perform pg_advisory_xact_lock(hashtextextended(concat_ws(':', 'recording-presented-files', target_tenant_id, target_episode_id), 0));
    for change in
        select recording.id as recording_id, coalesce(saved.revision, 0) + 1 as revision,
            greatest(coalesce(saved.at_ms, 0), (extract(epoch from clock_timestamp()) * 1000)::bigint) as at_ms,
            shown.document_id, shown.page, shown.started_at_ms, shown.zoom, shown.view_x, shown.view_y,
            (shown.document_id, shown.page, shown.started_at_ms)
                is not distinct from (saved.document_id, saved.page, saved.started_at_ms) as scrolled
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
    loop
        -- Scrolling leaves room for page turns, so that a video never stays on the wrong page.
        most := case when change.scrolled then 15000 else 20000 end;
        perform note_recording_limit(target_tenant_id, change.recording_id, case when change.scrolled then 'scroll' else 'presented_file' end,
            change.revision, most);
        if change.revision <= most then
            insert into recording_presented_files (recording_id, revision, at_ms, document_id, page, started_at_ms, zoom, view_x, view_y)
            values (change.recording_id, change.revision, change.at_ms, change.document_id, change.page, change.started_at_ms,
                change.zoom, change.view_x, change.view_y);
        end if;
    end loop;
end;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
create or replace function save_recording_moment(target_tenant_id uuid, target_episode_id uuid, moment_kind text, moment_at_ms bigint, moment jsonb)
returns void language plpgsql as $$
declare
    moment_bytes constant bigint := octet_length(moment::text);
    -- Pointing may fill half of the space, so there is always room for writing and cards.
    space_source constant text := case when moment_kind = 'pointer' then 'pointer_bytes' else 'moment_bytes' end;
    space constant bigint := case when moment_kind = 'pointer' then 12582912 else 25165824 end;
    saved record;
begin
    -- The insert below needs this row lock. Taking it first keeps every writer in one order. Presented files take the
    -- same two locks, because one transaction can save both.
    perform 1 from recordings recording
    where recording.tenant_id = target_tenant_id and recording.episode_id = target_episode_id
    order by recording.id
    for key share;
    perform pg_advisory_xact_lock(hashtextextended(concat_ws(':', 'recording-presented-files', target_tenant_id, target_episode_id), 0));
    for saved in
        select recording.id as recording_id, coalesce(last.ordinal, 0) + 1 as ordinal, coalesce(last.total_bytes, 0) + moment_bytes as total_bytes
        from recordings recording
        join recording_pipelines pipeline on pipeline.recording_id = recording.id and pipeline.tenant_id = recording.tenant_id
        left join lateral (
            select kept.ordinal, kept.total_bytes
            from recording_moments kept
            where kept.recording_id = recording.id
            order by kept.ordinal desc
            limit 1
        ) last on true
        where recording.tenant_id = target_tenant_id and recording.episode_id = target_episode_id
          and pipeline.state in ('capture_leased', 'capturing_segmented') and pipeline.stop_requested_at is null
    loop
        perform note_recording_limit(target_tenant_id, saved.recording_id, 'moment_size', moment_bytes, 1048576);
        -- A moment that is too big by itself says nothing about the space that is left.
        continue when moment_bytes > 1048576;
        perform note_recording_limit(target_tenant_id, saved.recording_id, 'moments', saved.ordinal, 200000);
        perform note_recording_limit(target_tenant_id, saved.recording_id, space_source, saved.total_bytes, space);
        if saved.ordinal <= 200000 and saved.total_bytes <= space then
            insert into recording_moments (recording_id, ordinal, at_ms, kind, moment, total_bytes)
            values (saved.recording_id, saved.ordinal, coalesce(moment_at_ms, (extract(epoch from clock_timestamp()) * 1000)::bigint),
                moment_kind, save_recording_moment.moment, saved.total_bytes);
        end if;
    end loop;
end;
$$;
-- +goose StatementEnd

-- Saves what is up now again, after a live change could not. The video is right from here on; what it shows between the
-- miss and this moment stays as it was. Answers how many misses this settled.
-- +goose StatementBegin
create function repair_recording_capture(target_recording_id uuid) returns integer language plpgsql set lock_timeout = '2s' as $$
declare
    recorded recordings;
    recorded_pages jsonb;
    recorded_cards jsonb;
    repaired integer;
    layer sync_document_annotation_layers;
    card sync_agent_cards;
begin
    select recording.* into recorded
    from recordings recording
    join recording_pipelines pipeline on pipeline.recording_id = recording.id and pipeline.tenant_id = recording.tenant_id
    where recording.id = target_recording_id
      and pipeline.state in ('capture_leased', 'capturing_segmented') and pipeline.stop_requested_at is null;
    if not found then
        return 0;
    end if;
    -- A miss that commits after this is for the next repair.
    update recording_capture_misses set repaired_at = clock_timestamp()
    where recording_id = target_recording_id and repaired_at is null and error_code not in ('limit', 'near_limit');
    get diagnostics repaired = row_count;
    if repaired = 0 then
        return 0;
    end if;
    -- What the video still shows. A full Recording takes a while to read, so this comes before the locks that live changes need.
    select coalesce(jsonb_agg(last.moment - 'marks' - 'change'), '[]') into recorded_pages
    from (
        select distinct on (kept.moment->'document_id', kept.moment->'page') kept.moment
        from recording_moments kept
        where kept.recording_id = target_recording_id and kept.kind in ('page_marks', 'page_change')
        order by kept.moment->'document_id', kept.moment->'page', kept.ordinal desc
    ) last
    where last.moment->'marks' is distinct from '[]';
    select coalesce(jsonb_agg(last.moment - 'card'), '[]') into recorded_cards
    from (
        select distinct on (kept.moment->'card_id') kept.moment
        from recording_moments kept
        where kept.recording_id = target_recording_id and kept.kind = 'card'
        order by kept.moment->'card_id', kept.ordinal desc
    ) last
    where last.moment->'card' <> 'null';

    -- This takes the locks, so that what follows reads every change that was saved before it.
    perform save_recording_presented_file(recorded.tenant_id, recorded.episode_id);
    for layer in
        select live.* from sync_document_annotation_layers live
        where live.tenant_id = recorded.tenant_id and live.episode_id = recorded.episode_id
        order by live.document_id, live.page
    loop
        perform save_recording_page_marks(layer);
    end loop;
    for layer.document_id, layer.page in
        select (gone->>'document_id')::uuid, (gone->>'page')::integer from jsonb_array_elements(recorded_pages) gone
        where not exists (
            select 1 from sync_document_annotation_layers live
            where live.tenant_id = recorded.tenant_id and live.episode_id = recorded.episode_id
              and live.document_id = (gone->>'document_id')::uuid and live.page = (gone->>'page')::integer
        )
    loop
        layer.tenant_id := recorded.tenant_id;
        layer.space_id := recorded.space_id;
        layer.episode_id := recorded.episode_id;
        layer.paused := false;
        layer.marks := '{}';
        perform save_recording_page_marks(layer);
    end loop;
    for card in
        select live.* from sync_agent_cards live
        where live.tenant_id = recorded.tenant_id and live.episode_id = recorded.episode_id
          and coalesce(jsonb_typeof(live.payload->'audience'), 'null') = 'null'
        order by live.created_at, live.card_id
    loop
        perform save_recording_card(card, true);
    end loop;
    for card.card_id, card.sender_participant_id in
        select gone->>'card_id', (gone->>'sender_id')::uuid from jsonb_array_elements(recorded_cards) gone
        where not exists (
            select 1 from sync_agent_cards live
            where live.tenant_id = recorded.tenant_id and live.episode_id = recorded.episode_id and live.card_id = gone->>'card_id'
              and coalesce(jsonb_typeof(live.payload->'audience'), 'null') = 'null'
        )
    loop
        card.tenant_id := recorded.tenant_id;
        card.episode_id := recorded.episode_id;
        perform save_recording_card(card, false);
    end loop;
    return repaired;
end;
$$;
-- +goose StatementEnd

-- +goose Down
drop function repair_recording_capture(uuid);
-- +goose StatementBegin
create or replace function save_recording_moment(target_tenant_id uuid, target_episode_id uuid, moment_kind text, moment_at_ms bigint, moment jsonb)
returns void language plpgsql as $$
begin
    -- The insert below needs this row lock. Taking it first keeps every writer in one order. Presented files take the
    -- same two locks, because one transaction can save both.
    perform 1 from recordings recording
    where recording.tenant_id = target_tenant_id and recording.episode_id = target_episode_id
    order by recording.id
    for key share;
    perform pg_advisory_xact_lock(hashtextextended(concat_ws(':', 'recording-presented-files', target_tenant_id, target_episode_id), 0));
    insert into recording_moments (recording_id, ordinal, at_ms, kind, moment, total_bytes)
    select recording.id, coalesce(saved.ordinal, 0) + 1,
        coalesce(moment_at_ms, (extract(epoch from clock_timestamp()) * 1000)::bigint),
        moment_kind, save_recording_moment.moment,
        coalesce(saved.total_bytes, 0) + octet_length(save_recording_moment.moment::text)
    from recordings recording
    join recording_pipelines pipeline on pipeline.recording_id = recording.id and pipeline.tenant_id = recording.tenant_id
    left join lateral (
        select last.ordinal, last.total_bytes
        from recording_moments last
        where last.recording_id = recording.id
        order by last.ordinal desc
        limit 1
    ) saved on true
    where recording.tenant_id = target_tenant_id and recording.episode_id = target_episode_id
      and pipeline.state in ('capture_leased', 'capturing_segmented') and pipeline.stop_requested_at is null
      and coalesce(saved.ordinal, 0) < 200000
      and octet_length(save_recording_moment.moment::text) <= 1048576
      -- Pointing may fill half of the space, so there is always room for writing and cards.
      and coalesce(saved.total_bytes, 0) + octet_length(save_recording_moment.moment::text)
          <= case when moment_kind = 'pointer' then 12582912 else 25165824 end;
end;
$$;
-- +goose StatementEnd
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
drop function note_recording_limit(uuid, uuid, text, bigint, bigint);
-- The source check stays as it is, because rows with the new sources may exist.
drop index recording_capture_misses_unreported_idx;
drop index recording_capture_misses_limit_idx;
alter table recording_capture_misses drop column reported_at, drop column repaired_at;
