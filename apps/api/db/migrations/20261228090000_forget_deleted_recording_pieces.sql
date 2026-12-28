-- +goose Up
-- A class is recorded in pieces of about ten seconds. Each piece keeps an allocation, a bundle and a cleanup job here.
-- Nothing needs them once the piece's file is gone. The week leaves time to look into a deletion that went wrong.
-- +goose StatementBegin
create function recording_piece_file_gone(piece_recording_id uuid, piece_object_key text)
returns boolean
language sql
stable
as $$
    select exists (
        select 1
        from transcription_cleanup_jobs cleanup
        where cleanup.recording_id = piece_recording_id
          and cleanup.object_key = piece_object_key
          and cleanup.state = 'completed'
          and cleanup.verified_at <= now() - interval '7 days'
    );
$$;
-- +goose StatementEnd

-- +goose StatementBegin
create or replace function reject_recording_bundle_allocation_delete() returns trigger
language plpgsql as $$
begin
    if tg_op = 'DELETE' then
        if recording_piece_file_gone(old.recording_id, old.object_key) then
            return old;
        end if;
    end if;
    raise exception 'recording bundle allocations are append-only until their file is deleted';
end;
$$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
create or replace function reject_recording_bundle_allocation_delete() returns trigger
language plpgsql as $$
begin
    raise exception 'recording bundle allocations are append-only';
end;
$$;
-- +goose StatementEnd
drop function recording_piece_file_gone(uuid, text);
