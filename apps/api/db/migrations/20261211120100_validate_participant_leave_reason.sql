-- +goose Up
-- Validating scans participants under SHARE UPDATE EXCLUSIVE, which lets joins and leaves keep writing.
alter table participants validate constraint participants_last_left_reason_check;

-- +goose Down
-- Validation changes no definition, so there is nothing to undo.
select 1;
