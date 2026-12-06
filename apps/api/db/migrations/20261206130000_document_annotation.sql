-- +goose Up
SET LOCAL lock_timeout = '500ms';

-- One annotation layer per page of one presentation of a Document. Sync creates
-- a page's row on its first mark. Presenting rewrites its Document rows on every
-- command, so a cascade would drop marks on each page turn; instead a deferred
-- trigger removes a presentation's layers once its Document row is gone at commit.
create table sync_document_annotation_layers (
    tenant_id uuid not null,
    space_id uuid not null,
    episode_id uuid not null,
    document_id uuid not null,
    page integer not null check (page between 1 and 10000),
    layer_id uuid not null unique,
    revision bigint not null default 1 check (revision > 0),
    fence bigint not null default 1 check (fence > 0),
    paused boolean not null default false,
    marks jsonb not null default '{}',
    requests jsonb not null default '{}',
    history jsonb not null default '{}',
    last_change jsonb,
    next_expiry_at_ms bigint,
    started_at_ms bigint not null,
    primary key (tenant_id, space_id, episode_id, document_id, page)
);

create table sync_document_annotation_receipts (
    layer_id uuid not null references sync_document_annotation_layers(layer_id) on delete cascade,
    participant_id uuid not null,
    generation bigint not null,
    operation_id uuid not null,
    fingerprint bytea not null,
    revision bigint not null,
    expires_at_ms bigint not null,
    primary key (layer_id, participant_id, generation, operation_id)
);
create index sync_document_annotation_receipts_expiry
    on sync_document_annotation_receipts(expires_at_ms);

-- +goose StatementBegin
create function sync_document_annotation_layer_changed() returns trigger language plpgsql as $$
begin
    if tg_op = 'UPDATE' and new.revision = old.revision then
        return null;
    end if;
    if tg_op = 'DELETE' then
        perform pg_notify('chalk_document_annotation', concat_ws(':', old.tenant_id, old.space_id, old.episode_id, 'control'));
    else
        perform pg_notify('chalk_document_annotation', concat_ws(':', new.tenant_id, new.space_id, new.episode_id,
            case when tg_op = 'INSERT' or old.fence is distinct from new.fence then 'control' else 'marks' end));
    end if;
    return null;
end;
$$;
-- +goose StatementEnd

create trigger sync_document_annotation_layer_changed
    after insert or update or delete on sync_document_annotation_layers
    for each row execute function sync_document_annotation_layer_changed();

-- Who may draw changed. As for screens, stored pages advance their fence, which drops ink drawn
-- under the old access, and settle the requests it answers. Pages without marks have no row, so
-- sockets also re-read access on a control notification.
-- +goose StatementBegin
create function sync_document_annotation_authority_changed() returns trigger language plpgsql as $$
declare
    scope record;
begin
    if tg_op = 'DELETE' then
        scope := old;
    else
        scope := new;
    end if;
    update sync_document_annotation_layers
    set revision = revision + 1, fence = fence + 1, last_change = null,
        requests = case
            when tg_table_name = 'sync_whiteboard_draw_policies' then '{}'::jsonb
            else requests - coalesce(
                case when tg_table_name = 'participants' then to_jsonb(scope)->>'id'
                     else to_jsonb(scope)->>'participant_id' end, '')
        end
    where tenant_id = scope.tenant_id and space_id = scope.space_id and episode_id = scope.episode_id;
    perform pg_notify('chalk_document_annotation', concat_ws(':', scope.tenant_id, scope.space_id, scope.episode_id, 'control'));
    return null;
end;
$$;
-- +goose StatementEnd

create trigger sync_document_annotation_policy_changed
    after insert or update or delete on sync_whiteboard_draw_policies
    for each row execute function sync_document_annotation_authority_changed();
create trigger sync_document_annotation_grant_changed
    after insert or update or delete on sync_whiteboard_permissions
    for each row execute function sync_document_annotation_authority_changed();
create trigger sync_document_annotation_participant_changed
    after update on participants
    for each row when (
        old.status is distinct from new.status or old.generation is distinct from new.generation
        or old.capabilities is distinct from new.capabilities or old.name is distinct from new.name
    ) execute function sync_document_annotation_authority_changed();

-- +goose StatementBegin
create function sync_document_annotation_presentation_ended() returns trigger language plpgsql as $$
begin
    delete from sync_document_annotation_layers layer
    where layer.tenant_id = old.tenant_id and layer.space_id = old.space_id
      and layer.episode_id = old.episode_id and layer.document_id = old.document_id
      and not exists (
          select 1 from sync_presenting_documents document
          where document.tenant_id = layer.tenant_id and document.space_id = layer.space_id
            and document.episode_id = layer.episode_id and document.document_id = layer.document_id
            and document.started_at_ms = layer.started_at_ms
      );
    return null;
end;
$$;
-- +goose StatementEnd

create constraint trigger sync_document_annotation_presentation_ended
    after delete on sync_presenting_documents
    deferrable initially deferred
    for each row execute function sync_document_annotation_presentation_ended();

-- +goose Down
drop trigger sync_document_annotation_participant_changed on participants;
drop trigger sync_document_annotation_grant_changed on sync_whiteboard_permissions;
drop trigger sync_document_annotation_policy_changed on sync_whiteboard_draw_policies;
drop function sync_document_annotation_authority_changed();
drop trigger sync_document_annotation_presentation_ended on sync_presenting_documents;
drop function sync_document_annotation_presentation_ended();
drop trigger sync_document_annotation_layer_changed on sync_document_annotation_layers;
drop function sync_document_annotation_layer_changed();
drop table sync_document_annotation_receipts;
drop table sync_document_annotation_layers;
