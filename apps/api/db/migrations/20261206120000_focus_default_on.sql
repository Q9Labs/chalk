-- +goose Up
-- New Spaces start with Focus on. Existing Spaces keep whatever their owners chose.
alter table spaces alter column focus set default '{"enabled":true}'::jsonb;

-- +goose Down
alter table spaces alter column focus set default '{"enabled":false}'::jsonb;
