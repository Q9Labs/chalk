-- +goose Up
-- A standing node is a window node the controller keeps serving in its region at all times, whatever the demand. On a
-- new release it boots the replacement first and drains the old node only once the new one serves, so its live
-- Episodes end where they started. region is null on a node from before this column: the controller's own region.
alter table sfu_window_nodes add column region text check (region ~ '^[a-z]{3}[0-9]{1,2}$');
alter table sfu_window_nodes add column standing boolean not null default false;
alter table sfu_window_nodes add constraint sfu_window_nodes_standing_region check (not standing or region is not null);

-- +goose Down
alter table sfu_window_nodes drop constraint sfu_window_nodes_standing_region;
alter table sfu_window_nodes drop column standing;
alter table sfu_window_nodes drop column region;
