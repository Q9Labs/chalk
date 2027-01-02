-- +goose Up
-- The class video is saved by triggers that run as the call's own changes commit. A lock or an error there used to undo
-- the change itself, so a participant could fail to leave. Now the change always stands, and what the video lost is
-- written down here.
SET LOCAL lock_timeout = '500ms';

-- Nothing here waits for another transaction. A foreign key to recordings would take the very lock that a save just
-- gave up on, and so would a unique key that two changes share.
create table recording_capture_misses (
    id bigint generated always as identity primary key,
    tenant_id uuid not null,
    recording_id uuid not null,
    source text not null check (source in ('presented_file', 'page_marks', 'card')),
    -- The SQLSTATE of what went wrong, or 'skipped' after an earlier failure in the same transaction.
    error_code text not null check (octet_length(error_code) between 1 and 64),
    missed_at timestamptz not null default clock_timestamp()
);
create index recording_capture_misses_recording_idx on recording_capture_misses (recording_id, id);

-- Remembers the Episode until the transaction ends, so that its later saves are not tried.
-- +goose StatementBegin
create function save_recording_capture_miss(target_tenant_id uuid, target_episode_id uuid, missed_source text, missed_error_code text)
returns void language plpgsql as $$
begin
    perform set_config('chalk.recording_missed_episodes',
        concat_ws(',', nullif(current_setting('chalk.recording_missed_episodes', true), ''), target_episode_id), true);
    begin
        insert into recording_capture_misses (tenant_id, recording_id, source, error_code)
        select recording.tenant_id, recording.id, missed_source, missed_error_code
        from recordings recording
        join recording_pipelines pipeline on pipeline.recording_id = recording.id and pipeline.tenant_id = recording.tenant_id
        where recording.tenant_id = target_tenant_id and recording.episode_id = target_episode_id
          and pipeline.state in ('capture_leased', 'capturing_segmented') and pipeline.stop_requested_at is null;
    exception when others then
        raise warning 'recording capture miss was not saved: %', sqlstate;
    end;
end;
$$;
-- +goose StatementEnd

-- After one failure, the rest of the transaction saves nothing more, so a held lock is waited for once.
-- +goose StatementBegin
create function skip_recording_save(target_tenant_id uuid, target_episode_id uuid, skipped_source text) returns boolean language plpgsql as $$
declare
    missed_episodes text := coalesce(current_setting('chalk.recording_missed_episodes', true), '');
begin
    if missed_episodes = '' then
        return false;
    end if;
    if position(target_episode_id::text in missed_episodes) = 0 then
        perform save_recording_capture_miss(target_tenant_id, target_episode_id, skipped_source, 'skipped');
    end if;
    return true;
end;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
create or replace function recording_presented_file_changed() returns trigger language plpgsql set lock_timeout = '200ms' as $$
declare
    changed_tenant_id uuid := coalesce(new.tenant_id, old.tenant_id);
    changed_episode_id uuid := coalesce(new.episode_id, old.episode_id);
begin
    if skip_recording_save(changed_tenant_id, changed_episode_id, 'presented_file') then
        return null;
    end if;
    begin
        perform save_recording_presented_file(changed_tenant_id, changed_episode_id);
    exception when others then
        perform save_recording_capture_miss(changed_tenant_id, changed_episode_id, 'presented_file', sqlstate);
    end;
    return null;
end;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
create or replace function recording_page_marks_changed() returns trigger language plpgsql set lock_timeout = '200ms' as $$
declare
    changed_tenant_id uuid := coalesce(new.tenant_id, old.tenant_id);
    changed_episode_id uuid := coalesce(new.episode_id, old.episode_id);
begin
    if skip_recording_save(changed_tenant_id, changed_episode_id, 'page_marks') then
        return null;
    end if;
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
    exception when others then
        perform save_recording_capture_miss(changed_tenant_id, changed_episode_id, 'page_marks', sqlstate);
    end;
    return null;
end;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
create or replace function recording_card_changed() returns trigger language plpgsql set lock_timeout = '200ms' as $$
declare
    changed_tenant_id uuid := coalesce(new.tenant_id, old.tenant_id);
    changed_episode_id uuid := coalesce(new.episode_id, old.episode_id);
    was_public boolean := tg_op <> 'INSERT' and coalesce(jsonb_typeof(old.payload->'audience'), 'null') = 'null';
    is_public boolean := tg_op <> 'DELETE' and coalesce(jsonb_typeof(new.payload->'audience'), 'null') = 'null';
begin
    if not (was_public or is_public) or skip_recording_save(changed_tenant_id, changed_episode_id, 'card') then
        return null;
    end if;
    begin
        if is_public then
            perform save_recording_card(new, true);
        else
            perform save_recording_card(old, false);
        end if;
    exception when others then
        perform save_recording_capture_miss(changed_tenant_id, changed_episode_id, 'card', sqlstate);
    end;
    return null;
end;
$$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
create or replace function recording_card_changed() returns trigger language plpgsql as $$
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
-- +goose StatementBegin
create or replace function recording_page_marks_changed() returns trigger language plpgsql as $$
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
-- +goose StatementBegin
create or replace function recording_presented_file_changed() returns trigger language plpgsql as $$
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
drop function skip_recording_save(uuid, uuid, text);
drop function save_recording_capture_miss(uuid, uuid, text, text);
drop table recording_capture_misses;
