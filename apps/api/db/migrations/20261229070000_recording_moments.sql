-- +goose Up
-- Class videos draw what people wrote on a presented file, where they pointed, and the AI's cards. Sync keeps only what
-- is live now, so each change is kept here while a Recording captures, and frozen with its presentation. The triggers
-- wait for commit: they then take their locks last and cannot deadlock with the rows Sync and the API lock on the way.
SET LOCAL lock_timeout = '500ms';

create table recording_moments (
    recording_id uuid not null references recordings(id) on delete cascade,
    ordinal integer not null check (ordinal between 1 and 200000),
    at_ms bigint not null check (at_ms >= 0),
    kind text not null check (kind in ('checkpoint', 'page_marks', 'page_change', 'card', 'pointer')),
    moment jsonb not null check (octet_length(moment::text) <= 1048576),
    -- What the Recording keeps up to and with this row, so that a busy class stops at its limit.
    total_bytes bigint not null check (total_bytes > 0),
    primary key (recording_id, ordinal)
);

-- +goose StatementBegin
create function save_recording_moment(target_tenant_id uuid, target_episode_id uuid, moment_kind text, moment_at_ms bigint, moment jsonb)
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

-- While drawing is paused, only the presenter's marks show.
-- +goose StatementBegin
create function recording_page_presenter(layer sync_document_annotation_layers) returns uuid language sql stable as $$
    select coalesce((
        select document.presenter_id from sync_presenting_documents document
        where document.tenant_id = layer.tenant_id and document.space_id = layer.space_id
          and document.episode_id = layer.episode_id and document.document_id = layer.document_id
    ), '00000000-0000-0000-0000-000000000000');
$$;
-- +goose StatementEnd

-- +goose StatementBegin
create function save_recording_page_marks(layer sync_document_annotation_layers) returns void language plpgsql as $$
begin
    perform save_recording_moment(layer.tenant_id, layer.episode_id, 'page_marks', null, jsonb_build_object(
        'document_id', layer.document_id, 'page', layer.page,
        'presenter_id', recording_page_presenter(layer), 'paused', layer.paused,
        'marks', coalesce((select jsonb_agg(mark order by (mark->>'created_revision')::bigint) from jsonb_each(layer.marks) item(id, mark)), '[]'::jsonb)
    ));
end;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
create function recording_page_marks_changed() returns trigger language plpgsql as $$
begin
    if tg_op = 'UPDATE' then
        -- A change of who may draw leaves the marks as they are, and has no last change.
        if new.revision <> old.revision and new.last_change is not null then
            perform save_recording_moment(new.tenant_id, new.episode_id, 'page_change', null,
                jsonb_build_object('document_id', new.document_id, 'page', new.page,
                    'presenter_id', recording_page_presenter(new), 'change', new.last_change));
        end if;
    elsif tg_op = 'INSERT' then
        perform save_recording_page_marks(new);
    else
        -- The file was taken down. Presented again, it starts clean.
        old.marks := '{}';
        perform save_recording_page_marks(old);
    end if;
    return null;
end;
$$;
-- +goose StatementEnd

create constraint trigger recording_page_marks_changed
    after insert or update or delete on sync_document_annotation_layers
    deferrable initially deferred
    for each row execute function recording_page_marks_changed();

-- Only a card for everyone is in the video. One for some people, and what anyone answered, never leaves Sync's tables.
-- +goose StatementBegin
create function save_recording_card(card sync_agent_cards, shown boolean) returns void language plpgsql as $$
begin
    perform save_recording_moment(card.tenant_id, card.episode_id, 'card', null, jsonb_build_object(
        'card_id', card.card_id, 'sender_id', card.sender_participant_id,
        'card', case when shown then card.payload - 'audience' - 'responders' else 'null'::jsonb end
    ));
end;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
create function recording_card_changed() returns trigger language plpgsql as $$
declare
    was_public boolean := tg_op <> 'INSERT' and coalesce(jsonb_typeof(old.payload->'audience'), 'null') = 'null';
    is_public boolean := tg_op <> 'DELETE' and coalesce(jsonb_typeof(new.payload->'audience'), 'null') = 'null';
begin
    if is_public then
        perform save_recording_card(new, true);
    elsif was_public then
        perform save_recording_card(old, false);
    end if;
    return null;
end;
$$;
-- +goose StatementEnd

create constraint trigger recording_card_changed
    after insert or update or delete on sync_agent_cards
    deferrable initially deferred
    for each row execute function recording_card_changed();

-- +goose StatementBegin
create function recording_moments_follow_capture() returns trigger language plpgsql as $$
declare
    captured_episode_id uuid;
    layer sync_document_annotation_layers;
    card sync_agent_cards;
begin
    select recording.episode_id into captured_episode_id
    from recordings recording
    where recording.id = new.recording_id and recording.tenant_id = new.tenant_id;
    -- This waits for whoever is saving a moment, and saves nothing itself once capture completed.
    perform save_recording_moment(new.tenant_id, captured_episode_id, 'checkpoint', null, '{}');
    -- The presentation was frozen before capture completed.
    if new.capture_completed_at is not null then
        delete from recording_moments where recording_id = new.recording_id;
        return null;
    end if;
    -- Marks and cards can be up before capture begins, or change while a lost capture waits for its next attempt.
    for layer in
        select live.* from sync_document_annotation_layers live
        where live.tenant_id = new.tenant_id and live.episode_id = captured_episode_id and live.marks <> '{}'
        order by live.document_id, live.page
    loop
        perform save_recording_page_marks(layer);
    end loop;
    for card in
        select live.* from sync_agent_cards live
        where live.tenant_id = new.tenant_id and live.episode_id = captured_episode_id
          and coalesce(jsonb_typeof(live.payload->'audience'), 'null') = 'null'
        order by live.created_at, live.card_id
    loop
        perform save_recording_card(card, true);
    end loop;
    return null;
end;
$$;
-- +goose StatementEnd

create constraint trigger recording_moments_follow_capture
    after update on recording_pipelines
    deferrable initially deferred
    for each row when (
        (new.state = 'capture_leased' and old.state is distinct from new.state)
        or (new.capture_completed_at is not null and old.capture_completed_at is null)
    ) execute function recording_moments_follow_capture();

alter table recording_presentation_assets
    drop constraint recording_presentation_assets_asset_kind_check;
alter table recording_presentation_assets
    add constraint recording_presentation_assets_asset_kind_check
        check (asset_kind in ('logo', 'avatar', 'chat_attachment', 'whiteboard_state', 'whiteboard_file', 'font', 'screen_annotation', 'presented_files', 'presented_page', 'live_moments'));

-- +goose Down
drop trigger recording_moments_follow_capture on recording_pipelines;
drop trigger recording_card_changed on sync_agent_cards;
drop trigger recording_page_marks_changed on sync_document_annotation_layers;
drop function recording_moments_follow_capture();
drop function recording_card_changed();
drop function save_recording_card(sync_agent_cards, boolean);
drop function recording_page_marks_changed();
drop function save_recording_page_marks(sync_document_annotation_layers);
drop function recording_page_presenter(sync_document_annotation_layers);
drop function save_recording_moment(uuid, uuid, text, bigint, jsonb);
drop table recording_moments;
-- Do not invalidate or delete already-frozen recording assets on rollback.
alter table recording_presentation_assets
    drop constraint recording_presentation_assets_asset_kind_check,
    add constraint recording_presentation_assets_asset_kind_check
        check (asset_kind in ('logo', 'avatar', 'chat_attachment', 'whiteboard_state', 'whiteboard_file', 'font', 'screen_annotation', 'presented_files', 'presented_page')) not valid;
