-- +goose Up
alter table spaces add column expected_size_tier text;

alter table spaces
    add constraint spaces_expected_size_tier_check
    check (expected_size_tier in ('small', 'medium', 'large')) not valid;

alter table spaces validate constraint spaces_expected_size_tier_check;

-- +goose Down
alter table spaces drop constraint if exists spaces_expected_size_tier_check;
alter table spaces drop column if exists expected_size_tier;
