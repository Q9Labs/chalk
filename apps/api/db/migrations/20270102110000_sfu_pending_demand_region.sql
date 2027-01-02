-- +goose Up
-- A class refused for room records the region nearest the person who started it, so the window controller opens room
-- there. Empty is the home region: rows an earlier API writes leave it empty and plan exactly as before.
alter table sfu_pending_demand
    add column region text not null default '' check (region ~ '^([a-z][a-z0-9-]{0,31})?$');

-- +goose Down
alter table sfu_pending_demand drop column if exists region;
