-- +goose Up
-- Sync deletes its row of a recording seven days after the class. The stored pieces are kept for longer, so a stopped
-- capture can still be finished without that row.
-- +goose StatementBegin
create or replace function recording_capture_finishable(target_recording_id uuid)
returns boolean language sql stable as $$
    select recording_capture_completion_available(target_recording_id) or exists (
        select 1 from recording_pipelines pipeline
        where pipeline.recording_id = target_recording_id
          and pipeline.stop_requested_at is not null
          and pipeline.capture_ready_at is not null
          and recording_capture_salvage_deadline(target_recording_id) > clock_timestamp()
          and exists (select 1 from recording_bundles bundle where bundle.recording_id = pipeline.recording_id)
          and recording_capture_finish_epoch(target_recording_id) is not null
    );
$$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
create or replace function recording_capture_finishable(target_recording_id uuid)
returns boolean language sql stable as $$
    select recording_capture_completion_available(target_recording_id) or exists (
        select 1 from recording_pipelines pipeline
        join sync_recordings recording on recording.recording_id = pipeline.recording_id
            and recording.tenant_id = pipeline.tenant_id
        where pipeline.recording_id = target_recording_id
          and pipeline.stop_requested_at is not null
          and pipeline.capture_ready_at is not null
          and recording_capture_salvage_deadline(target_recording_id) > clock_timestamp()
          and exists (select 1 from recording_bundles bundle where bundle.recording_id = pipeline.recording_id)
          and recording_capture_finish_epoch(target_recording_id) is not null
    );
$$;
-- +goose StatementEnd
