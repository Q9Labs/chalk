-- +goose Up
-- The recorder process that works for the worker beside a call's node. Each process that starts there takes the number
-- after the one it read, so the number orders them without a clock. Zero and null until a recorder that registers has run.
alter table recording_colocated_capture_workers
    add column process_number bigint not null default 0,
    add column process_id uuid,
    add constraint recording_colocated_capture_workers_process_check
        check (process_number >= 0 and (process_number = 0) = (process_id is null));

-- +goose Down
alter table recording_colocated_capture_workers
    drop constraint recording_colocated_capture_workers_process_check,
    drop column process_id,
    drop column process_number;
