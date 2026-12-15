-- +goose Up
-- An Episode a Tenant's server creates, such as a booking cron's, is placed provisionally: the server's
-- country says nothing about where the class is. This row marks it until its first device join, which
-- moves the binding to the region nearest that person through the generation-fenced binding move, or
-- keeps it where it is. The first join deletes the row in the same statement as the move, so concurrent
-- first joins serialize on it and only one places the Episode. Only new code reads or writes the table:
-- the previous release keeps the provisional placement, which is exactly where it placed every Episode.
create table episode_first_join_placements (
    episode_id uuid primary key references episodes(id) on delete cascade,
    tenant_id uuid not null,
    booked integer not null default 0 check (booked >= 0),
    created_at timestamptz not null default now()
);

-- +goose Down
drop table episode_first_join_placements;
