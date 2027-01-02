-- +goose Up
-- Counts how often a seat's role gained or lost subscribe. The same publications list differently before and after such
-- a change, and an SDK refuses two different lists under one sequence number, so the API adds this count to the sequence.
alter table participants add column subscribe_changes bigint not null default 0;

-- +goose StatementBegin
create function count_participant_subscribe_change() returns trigger language plpgsql as $$
begin
    new.subscribe_changes := old.subscribe_changes + 1;
    return new;
end;
$$;
-- +goose StatementEnd
create trigger participant_subscribe_change before update of capabilities on participants
    for each row when (('subscribe' = any (old.capabilities)) is distinct from ('subscribe' = any (new.capabilities)))
    execute function count_participant_subscribe_change();

-- +goose Down
drop trigger participant_subscribe_change on participants;
drop function count_participant_subscribe_change();
alter table participants drop column subscribe_changes;
