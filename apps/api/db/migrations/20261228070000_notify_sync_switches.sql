-- +goose Up
-- Each Sync node read the annotation and presenting switches every second, all day. With a NOTIFY when one changes,
-- it reads them once and then only every 15 s as a safety net (ChalkSync.Database.RuntimeSwitch).
SET LOCAL lock_timeout = '5s';
create trigger screen_annotation_settings_notify_sync
after insert or update or delete on screen_annotation_settings
for each statement execute function notify_sync_work();

create trigger presenting_settings_notify_sync
after insert or update or delete on presenting_settings
for each statement execute function notify_sync_work();

create trigger presenting_api_capability_notify_sync
after insert or update or delete on presenting_api_capability
for each statement execute function notify_sync_work();

-- +goose Down
SET LOCAL lock_timeout = '5s';
drop trigger presenting_api_capability_notify_sync on presenting_api_capability;
drop trigger presenting_settings_notify_sync on presenting_settings;
drop trigger screen_annotation_settings_notify_sync on screen_annotation_settings;
