-- +goose Up
-- A class the Chalk SFU refused for room leaves no Episode behind, so the window controller could not see it. The API
-- records it here, one row per Space, and the controller packs every row seen in the last two minutes.
create table sfu_pending_demand (
    tenant_id uuid not null,
    space_id uuid not null,
    expected_size integer not null check (expected_size between 1 and 64),
    first_waiting_at timestamptz not null,
    last_seen_at timestamptz not null,
    primary key (tenant_id, space_id),
    foreign key (tenant_id, space_id) references spaces(tenant_id, id) on delete cascade
);

-- The window controller connects as its own role with explicit table grants, so it needs this one too.
-- +goose StatementBegin
do $$
begin
    if exists (select 1 from pg_roles where rolname = 'chalk_sfu_window_controller') then
        grant select on sfu_pending_demand to chalk_sfu_window_controller;
    end if;
end;
$$;
-- +goose StatementEnd

-- A booking created, moved, resized or cancelled changes the window plan, so it wakes the controller at commit
-- instead of at its next 15 s pass.
-- +goose StatementBegin
create function notify_sfu_window_demand() returns trigger
language plpgsql as $$
begin
    perform pg_notify('chalk_sfu_window_demand', '');
    return null;
end;
$$;
-- +goose StatementEnd

create trigger scheduled_episodes_wake_sfu_window
after insert or update or delete on scheduled_episodes
for each statement execute function notify_sfu_window_demand();

-- +goose Down
drop trigger if exists scheduled_episodes_wake_sfu_window on scheduled_episodes;
drop function if exists notify_sfu_window_demand();
drop table if exists sfu_pending_demand;
