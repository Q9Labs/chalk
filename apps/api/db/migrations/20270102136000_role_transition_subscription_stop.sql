-- +goose Up
-- A role change that takes subscribe away is one more child of a role transition: it stops what the seat receives.
-- It names no source, because a seat's subscriptions have none.
alter table sync_external_operations
    drop constraint sync_external_operations_operation_name_check,
    add constraint sync_external_operations_operation_name_check
        check (operation_name in (
            'admit_participant', 'deny_admission', 'admission_request_expired', 'mute_participant',
            'stop_participant_camera', 'stop_participant_screen_share',
            'remove_participant', 'start_recording', 'stop_recording',
            'recording_capture_ready', 'recording_capture_stopped', 'recording_capture_failed',
            'participant_leave', 'end_episode', 'extend_episode', 'tenant_assign_roles', 'tenant_set_deadline',
            'tenant_end_episode', 'maximum_episode_duration_expired',
            'role_transition_cleanup', 'role_transition_source_stop', 'role_transition_subscription_stop'
        ));
-- The baseline left this CHECK unnamed, so the migration finds it by what it says.
-- chalk:removed-in #2295
-- +goose StatementBegin
do $$
declare
    parent_check text;
begin
    select conname into strict parent_check
    from pg_constraint
    where conrelid = 'sync_external_operations'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) like '%role_transition_cleanup%parent_external_operation_id IS NULL%';
    execute format('alter table sync_external_operations drop constraint %I', parent_check);
end
$$;
-- +goose StatementEnd
alter table sync_external_operations
    add constraint sync_external_operations_parent_operation_check
        check (
            (operation_name = 'role_transition_cleanup' and parent_external_operation_id is null and source is null)
            or (operation_name = 'role_transition_source_stop' and parent_external_operation_id is not null and source is not null)
            or (operation_name = 'role_transition_subscription_stop' and parent_external_operation_id is not null and source is null)
            or (operation_name not in ('role_transition_cleanup', 'role_transition_source_stop', 'role_transition_subscription_stop')
                and parent_external_operation_id is null)
        );
alter table provider_operation_receipts
    drop constraint provider_operation_receipts_effect_check,
    add constraint provider_operation_receipts_effect_check check (effect in (
        'media.grant_publication', 'media.revoke_publication', 'media.close_subscriptions',
        'media.remove_participant', 'media.end_episode',
        'recording.start', 'recording.stop'
    ));
alter table provider_operation_receipts
    drop constraint provider_operation_receipts_effect_fields_check,
    add constraint provider_operation_receipts_effect_fields_check check (
        (
            effect in ('media.grant_publication', 'media.revoke_publication')
            and participant_id is not null
            and publication_source is not null
            and recording_id is null
        )
        or (
            effect in ('media.close_subscriptions', 'media.remove_participant')
            and participant_id is not null
            and publication_source is null
            and recording_id is null
        )
        or (
            effect = 'media.end_episode'
            and participant_id is null
            and publication_source is null
            and recording_id is null
        )
        or (
            effect in ('recording.start', 'recording.stop')
            and participant_id is null
            and publication_source is null
            and recording_id is not null
        )
    );

-- +goose Down
-- The wider checks also accept every row the previous release writes, and narrowing them would fail on a stored
-- subscription stop, so a rollback keeps them.
select 1;
