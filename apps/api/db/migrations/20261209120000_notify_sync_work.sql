-- +goose Up
-- Sync's lifecycle and external-operation consumers poll these queues. With a NOTIFY when a row becomes pending
-- and due, they poll an empty queue only every 2 s as a safety net instead of every 100 ms (ChalkSync.Database.WorkWake).
-- A claim or a retry pushes next_attempt_at into the future, so it sends nothing; the safety net picks the retry up.
SET LOCAL lock_timeout = '5s';
-- +goose StatementBegin
create function notify_sync_work() returns trigger
language plpgsql as $$
begin
    perform pg_notify('chalk_sync_work', tg_table_name);
    return null;
end;
$$;
-- +goose StatementEnd

create trigger sync_lifecycle_intents_notify_work
after insert or update of status, next_attempt_at on sync_lifecycle_intents
for each row when (new.status = 'pending' and new.next_attempt_at <= now())
execute function notify_sync_work();

create trigger sync_external_operations_notify_work
after insert or update of status, next_attempt_at on sync_external_operations
for each row when (new.status = 'pending' and new.next_attempt_at <= now())
execute function notify_sync_work();

-- +goose Down
SET LOCAL lock_timeout = '5s';
drop trigger sync_external_operations_notify_work on sync_external_operations;
drop trigger sync_lifecycle_intents_notify_work on sync_lifecycle_intents;
drop function notify_sync_work();
