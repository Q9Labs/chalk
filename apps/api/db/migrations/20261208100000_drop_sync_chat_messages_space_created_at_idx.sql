-- +goose NO TRANSACTION
-- +goose Up
-- No query filters Sync chat messages by created_at within a Space: readers go by sequence or by the
-- (tenant_id, space_id, ...) unique keys. Production showed zero scans of this index, and every chat append
-- still paid to maintain it.
drop index concurrently if exists sync_chat_messages_space_created_at_idx;

-- +goose Down
create index concurrently if not exists sync_chat_messages_space_created_at_idx
    on sync_chat_messages(tenant_id, space_id, created_at, sequence);
