-- +goose Up
-- One managed host runs an environment's API and Sync at a time. The host that runs them holds this single row and
-- changes beat every few seconds; another host starts them only when the row is free or its beat has stopped.
create table host_lease (
    only_row boolean primary key default true check (only_row),
    holder text not null default '',
    start_id text not null default '',
    beat bigint not null default 0,
    renewed_at timestamptz not null default now()
);

insert into host_lease default values;

-- +goose Down
drop table host_lease;
