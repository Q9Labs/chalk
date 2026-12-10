-- +goose Up
-- Direct transcription stores each speech batch as Ogg Opus. FLAC stays valid for
-- sources committed by earlier releases and for render workers still draining.
alter table recording_render_object_allocations drop constraint recording_render_allocations_purpose_facts_check;
alter table recording_render_object_allocations add constraint recording_render_allocations_purpose_facts_check check (
        (purpose = 'recording_video' and (state = 'reserved' or (expected_content_type = 'video/mp4' and expected_byte_size <= 34359738368 and expected_duration_millis between 1 and 14400000)))
        or (purpose = 'transcription_manifest' and (state = 'reserved' or (expected_content_type = 'application/json' and expected_byte_size <= 1048576 and expected_duration_millis is null)))
        or (purpose = 'transcription_audio' and (state = 'reserved' or (expected_content_type in ('audio/flac', 'audio/ogg') and expected_byte_size <= 524288000 and expected_duration_millis between 1 and 900000)))
);

-- +goose Down
-- Intentionally keeps accepting Ogg. Rows committed under this migration must stay
-- valid and updatable by the release rolled back to, which never writes Ogg itself.
select 1;
