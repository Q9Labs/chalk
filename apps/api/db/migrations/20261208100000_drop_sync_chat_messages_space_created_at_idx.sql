-- +goose NO TRANSACTION
-- +goose Up
-- Chat readers go by sequence or by the (tenant_id, space_id, ...) unique keys. The only reads that filter a Space's
-- messages by created_at are the per-person flood limits (person_recent_messages and person_usage), and #421 scoped
-- them to one person's participants and gave them sync_chat_messages_participant_usage_idx, which includes created_at.
-- Production showed zero scans of this index (8 Dec 2026), while every chat append still paid to maintain it.
-- chalk:removed-in #421
drop index concurrently if exists sync_chat_messages_space_created_at_idx;

-- +goose Down
create index concurrently if not exists sync_chat_messages_space_created_at_idx
    on sync_chat_messages(tenant_id, space_id, created_at, sequence);
