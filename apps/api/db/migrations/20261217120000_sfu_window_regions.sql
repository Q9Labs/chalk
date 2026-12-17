-- +goose Up
-- Window nodes open in more than one region. A node records the region it runs in, and a class refused for room the
-- region nearest the person who started it, so the controller opens room there. Empty is the home region: rows an
-- earlier API or controller writes leave it empty and plan exactly as before.
alter table sfu_window_nodes
    add column region text not null default '' check (region ~ '^([a-z][a-z0-9-]{0,31})?$');

alter table sfu_pending_demand
    add column region text not null default '' check (region ~ '^([a-z][a-z0-9-]{0,31})?$');

-- +goose Down
alter table sfu_pending_demand drop column if exists region;
alter table sfu_window_nodes drop column if exists region;
