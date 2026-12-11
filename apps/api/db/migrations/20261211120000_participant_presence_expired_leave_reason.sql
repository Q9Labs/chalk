-- +goose Up
-- A seat the presence sweep removed recorded 'left', the same as a person who chose to leave, so a phone that lost
-- its connection in the background read like a deliberate exit. Sync now records 'presence_expired' for it.
-- The check is redefined NOT VALID so this transaction holds its lock only for the catalog change; the next migration
-- validates existing rows in its own transaction, which does not block writes.
alter table participants drop constraint participants_last_left_reason_check;
alter table participants add constraint participants_last_left_reason_check
    check (last_left_reason in ('left', 'episode_ended', 'presence_expired')) not valid;

-- +goose Down
-- The older reason set has no word for an expired seat; it called it 'left'.
update participants set last_left_reason = 'left' where last_left_reason = 'presence_expired';
alter table participants drop constraint participants_last_left_reason_check;
alter table participants add constraint participants_last_left_reason_check
    check (last_left_reason in ('left', 'episode_ended'));
