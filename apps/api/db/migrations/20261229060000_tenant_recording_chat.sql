-- +goose Up
-- Chat is part of a class video unless the Tenant hides it.
alter table tenants add column recording_chat text not null default 'shown'
    check (recording_chat in ('shown', 'hidden'));

-- +goose Down
alter table tenants drop column recording_chat;
