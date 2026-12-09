-- +goose Up
-- The window controller records after each pass whether a class that finds no room will get some soon: a window
-- node is starting, or it may still open one under its node cap and monthly node time. The API reads it to tell a
-- participant to wait a moment (media.capacity_wait) instead of failing the call (media.unavailable).
create table sfu_window_controller_state (
    application_id text primary key,
    observed_at timestamptz not null,
    can_grow boolean not null
);

-- The window controller connects as its own role with explicit table grants.
-- +goose StatementBegin
do $$
begin
    if exists (select 1 from pg_roles where rolname = 'chalk_sfu_window_controller') then
        grant select, insert, update on sfu_window_controller_state to chalk_sfu_window_controller;
    end if;
end;
$$;
-- +goose StatementEnd

-- +goose Down
drop table sfu_window_controller_state;
