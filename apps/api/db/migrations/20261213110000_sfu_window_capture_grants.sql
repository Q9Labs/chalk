-- +goose Up
-- The window controller keeps a node while a capture of one of its Episodes holds a lease (IsSFUWindowNodeUnbound),
-- so it reads those four columns of recording_jobs. It also registers the capture worker beside each window node it
-- creates and revokes it when the node is deleted.
-- +goose StatementBegin
do $$
begin
    if exists (select 1 from pg_roles where rolname = 'chalk_sfu_window_controller') then
        grant select (episode_id, kind, state, lease_expires_at) on recording_jobs to chalk_sfu_window_controller;
        grant select, insert, update on recording_colocated_capture_workers to chalk_sfu_window_controller;
    end if;
end;
$$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
do $$
begin
    if exists (select 1 from pg_roles where rolname = 'chalk_sfu_window_controller') then
        revoke select (episode_id, kind, state, lease_expires_at) on recording_jobs from chalk_sfu_window_controller;
        revoke select, insert, update on recording_colocated_capture_workers from chalk_sfu_window_controller;
    end if;
end;
$$;
-- +goose StatementEnd
