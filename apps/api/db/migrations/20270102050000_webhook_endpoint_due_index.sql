-- +goose NO TRANSACTION
-- +goose Up
-- The webhook dispatcher claims again whenever a delivery finishes, so a claim must stay cheap with a large backlog.
-- This index lets it step from one endpoint with queued work to the next and read only that endpoint's first due
-- deliveries. Without it, every claim ranked every due delivery (about 100 ms with 50,000 due).
create index concurrently if not exists webhook_deliveries_endpoint_due_idx
    on webhook_deliveries (tenant_id, endpoint_id, next_attempt_at, created_at, id)
    where next_attempt_at is not null;

-- +goose Down
drop index concurrently if exists webhook_deliveries_endpoint_due_idx;
