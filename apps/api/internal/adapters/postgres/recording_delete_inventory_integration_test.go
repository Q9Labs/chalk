package postgres_test

import (
	"crypto/sha256"
	"errors"
	"sort"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/pagination"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/recordings"
	"github.com/q9labs/chalk/apps/api/internal/transcripts"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

func TestRecordingDeleteRemovesObjectsTombstonesAndPublishesOnce(t *testing.T) {
	ctx := t.Context()
	tx, fixture := newAllocationCleanupFixture(t, false, "render")
	defer tx.Rollback(ctx)
	execCleanupFixture(t, tx, `update recording_jobs set state = 'succeeded', terminal_at = now(), lease_token = null, lease_owner = null, lease_expires_at = null where id = $1`, fixture.jobID.Bytes())
	execCleanupFixture(t, tx, `update recording_pipelines set state = 'committed' where recording_id = $1`, fixture.recordingID.Bytes())

	var tenant pgtype.UUID
	if err := tx.QueryRow(ctx, `select tenant_id from recordings where id = $1`, fixture.recordingID.Bytes()).Scan(&tenant); err != nil {
		t.Fatal(err)
	}
	tenantID := utilities.IDFromBytes(tenant.Bytes)
	prefix := "tenants/" + tenantID.String() + "/recordings/"
	exportKey := prefix + fixture.recordingID.String() + "/render/1/recording_video/export.mp4"
	transcriptKey := prefix + fixture.recordingID.String() + "/transcripts/artifact.json"
	digest := sha256.Sum256([]byte("recording delete fixture"))
	execCleanupFixture(t, tx, `update recordings set storage_key = $1, storage_content_type = 'video/mp4', storage_size = 1, storage_checksum = $2, duration_millis = 1000, metadata = '{"private":true}'::jsonb where id = $3`, exportKey, digest[:], fixture.recordingID.Bytes())
	execCleanupFixture(t, tx, `insert into recording_artifacts (recording_id, tenant_id, render_job_id, object_key, content_type, byte_size, checksum, duration_millis, committed_at) values ($1, $2, $3, $4, 'video/mp4', 1, $5, 1000, now())`, fixture.recordingID.Bytes(), tenant.Bytes, fixture.jobID.Bytes(), exportKey, digest[:])
	transcriptID, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	execCleanupFixture(t, tx, `insert into transcriptions (id, tenant_id, recording_id, space_id, episode_id, status, languages, artifact_key, artifact_sha256, artifact_size, artifact_content_type, completed_at)
		select $1, tenant_id, id, space_id, episode_id, 'complete', array['en'], $2, $3, 1, 'application/json', now() from recordings where id = $4`, transcriptID.Bytes(), transcriptKey, digest[:], fixture.recordingID.Bytes())

	recordingPrefix := prefix + fixture.recordingID.String() + "/"
	bundleKey := recordingPrefix + "capture/1/bundles/9/capture.bundle"
	bundleAllocationKey := recordingPrefix + "capture/1/bundles/10/allocation.bundle"
	ownedAssetKey := recordingPrefix + "presentation/1/assets/frozen.png"
	sourceChunkKey := recordingPrefix + "render/1/transcription_audio/chunk.flac"
	spaceAssetKey := "whiteboard-v1/tenants/" + tenantID.String() + "/uploads/live.png"
	otherRecordingID, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	otherRecordingKey := prefix + otherRecordingID.String() + "/render/1/recording_video/other.mp4"
	transcriptPrefix := "tenants/" + tenantID.String() + "/transcripts/" + transcriptID.String()
	transcriptChunkSourceKey := transcriptPrefix + "/chunks/1/0/source.flac"
	transcriptChunkResultKey := transcriptPrefix + "/chunks/1/0/attempt-1.json"
	transcriptFinalResultKey := transcriptPrefix + "/attempts/1/document.json"
	transcriptChunkDeadLetterKey := transcriptPrefix + "/chunks/1/0/attempt-2.json"
	cleanupOnlyKey := transcriptPrefix + "/chunks/1/0/attempt-0-cleanup.json"

	execCleanupFixture(t, tx, `insert into recording_bundles (id, tenant_id, recording_id, capture_job_id, sequence_number, fencing_generation, object_key, content_type, codec, byte_size, checksum, monotonic_start_millis, monotonic_end_millis, media_start_millis, media_end_millis)
		values (gen_random_uuid(), $1, $2, $3, 90, 1, $4, 'application/vnd.chalk.recording-bundle+json', 'opus', 1, $5, 0, 1, 0, 1)`, tenant.Bytes, fixture.recordingID.Bytes(), fixture.jobID.Bytes(), bundleKey, digest[:])
	execCleanupFixture(t, tx, `insert into recording_bundle_allocations (id, tenant_id, episode_id, recording_id, job_id, object_handle, reservation_request_id, allocation_version, attempt_count, fencing_generation, capture_epoch, envelope_digest, sequence_number, codec, monotonic_start_millis, monotonic_end_millis, media_start_millis, media_end_millis, object_key, upload_token_hash, expected_byte_size, expected_checksum, content_type, expires_at, encryption_context_digest, state)
		select gen_random_uuid(), jobs.tenant_id, jobs.episode_id, jobs.recording_id, jobs.id, gen_random_uuid(), gen_random_uuid(), 10, 1, 1, 1, $1, 91, 'opus', 0, 1, 0, 1, $2, $1, 1, $1, 'application/vnd.chalk.recording-bundle+json', now() - interval '1 minute', $1, 'reserved' from recording_jobs jobs where jobs.id = $3`, digest[:], bundleAllocationKey, fixture.jobID.Bytes())
	var presentationHandle pgtype.UUID
	if err := tx.QueryRow(ctx, `select presentation_handle from recording_presentations where recording_id = $1`, fixture.recordingID.Bytes()).Scan(&presentationHandle); err != nil {
		t.Fatal(err)
	}
	for ordinal, assetKey := range []string{ownedAssetKey, spaceAssetKey, otherRecordingKey} {
		execCleanupFixture(t, tx, `insert into recording_presentation_assets (presentation_handle, tenant_id, recording_id, ordinal, asset_id, asset_kind, object_key, object_version, object_etag, content_type, byte_size, sha256)
			values ($1, $2, $3, $4, $5, 'whiteboard_file', $6, 'version', 'etag', 'image/png', 1, $7)`, presentationHandle.Bytes, tenant.Bytes, fixture.recordingID.Bytes(), ordinal, "asset-"+assetKey, assetKey, digest[:])
	}
	execCleanupFixture(t, tx, `insert into recording_transcription_source_chunks (id, recording_id, tenant_id, chunk_index, generation, start_ms, end_ms, identity_kind, track_class, storage_key, checksum, size, content_type, source_start_ms, source_end_ms)
		values (gen_random_uuid(), $1, $2, 0, 1, 0, 1000, 'shared', 'system-audio', $3, $4, 1, 'audio/flac', 0, 1000)`, fixture.recordingID.Bytes(), tenant.Bytes, sourceChunkKey, digest[:])
	chunkID, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	execCleanupFixture(t, tx, `insert into transcript_chunks (id, transcript_id, tenant_id, chunk_index, generation, start_ms, end_ms, identity_kind, track_class, storage_key, result_key, checksum, size, content_type)
		values ($1, $2, $3, 0, 1, 0, 1000, 'shared', 'system-audio', $4, $5, $6, 1, 'audio/flac')`, chunkID.Bytes(), transcriptID.Bytes(), tenant.Bytes, transcriptChunkSourceKey, transcriptChunkResultKey, digest[:])
	attemptID, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	execCleanupFixture(t, tx, `insert into transcription_attempts (id, transcript_id, chunk_id, generation, attempt, provider, model, provider_version, state)
		values ($1, $2, $3, 1, 1, 'fixture', 'fixture', 'fixture', 'accepted')`, attemptID.Bytes(), transcriptID.Bytes(), chunkID.Bytes())
	execCleanupFixture(t, tx, `insert into transcription_chunk_results (id, chunk_id, generation, attempt_id, provider, model, provider_version, result_key, result_sha256, result_size, result_content_type)
		values (gen_random_uuid(), $1, 1, $2, 'fixture', 'fixture', 'fixture', $3, $4, 1, 'application/json')`, chunkID.Bytes(), attemptID.Bytes(), transcriptChunkResultKey, digest[:])
	execCleanupFixture(t, tx, `insert into transcription_cleanup_jobs (id, tenant_id, transcript_id, recording_id, object_key, object_kind, due_at, state, verified_at)
		values (gen_random_uuid(), $1, $2, $3, $4, 'temp_result', now(), 'completed', now())`, tenant.Bytes, transcriptID.Bytes(), fixture.recordingID.Bytes(), cleanupOnlyKey)
	execCleanupFixture(t, tx, `insert into artifact_jobs (id, idempotency_key, tenant_id, episode_id, recording_id, transcript_id, artifact_kind, payload_schema_version, state, attempt_count, attempt_limit, terminal_at, updated_at)
		select gen_random_uuid(), 'dead-finalizer-' || $1::text, tenant_id, episode_id, recording_id, $1::uuid, 'transcription_finalize', 1, 'dead_letter', 1, 4, now() - interval '30 minutes', now() - interval '30 minutes' from transcriptions where id = $1::uuid`, transcriptID.String())
	execCleanupFixture(t, tx, `insert into artifact_jobs (id, idempotency_key, tenant_id, episode_id, recording_id, transcript_id, chunk_id, artifact_kind, payload_schema_version, state, attempt_count, attempt_limit, terminal_at, updated_at)
		select gen_random_uuid(), 'dead-chunk-' || $1::text, tenant_id, episode_id, recording_id, $1::uuid, $2::uuid, 'transcription_chunk', 1, 'dead_letter', 2, 4, now() - interval '30 minutes', now() - interval '30 minutes' from transcriptions where id = $1::uuid`, transcriptID.String(), chunkID.String())
	execCleanupFixture(t, tx, `insert into recordings (id, tenant_id, space_id, episode_id, status, storage_provider, storage_key)
		select $1, tenant_id, space_id, episode_id, 'completed', 'r2', $2 from recordings where id = $3`, otherRecordingID.Bytes(), otherRecordingKey, fixture.recordingID.Bytes())
	execCleanupFixture(t, tx, `insert into webhook_endpoints (id, tenant_id, name, enabled, revision, current_target_revision, current_secret_ciphertext) values (gen_random_uuid(), $1, 'delete subscriber', true, 1, 1, '\x01')`, tenant.Bytes)
	execCleanupFixture(t, tx, `insert into webhook_endpoint_revisions (id, tenant_id, endpoint_id, revision, url_ciphertext, url_redacted, api_version, event_types)
		select gen_random_uuid(), tenant_id, id, 1, '\x01', 'https://subscriber.invalid', 1, array['recording.deleted'] from webhook_endpoints where tenant_id = $1`, tenant.Bytes)

	ownedKeys := []string{exportKey, transcriptKey, "fixtures/presentation.json", "fixtures/assets.json", fixture.sourceKey,
		bundleKey, bundleAllocationKey, ownedAssetKey, sourceChunkKey, transcriptChunkSourceKey, transcriptChunkResultKey, transcriptFinalResultKey, transcriptChunkDeadLetterKey, cleanupOnlyKey}
	keys := append(append(append([]string{}, ownedKeys...), spaceAssetKey, otherRecordingKey), fixture.orphanKeys...)
	store := newRecordingDeleteObjectFake(keys...)
	objects := objectstorage.NewService(store)
	repository := postgres.NewRecordingRepositoryWithPool(sqlc.New(tx), nestedTransactor{tx})
	service := recordings.NewService(repository)
	input := struct {
		tenant, recording utilities.ID
	}{tenantID, fixture.recordingID}

	if err := service.Delete(ctx, input.tenant, input.recording, "api_key:55555555-5555-4555-8555-555555555555"); err != nil {
		t.Fatalf("delete recording: %v", err)
	}
	var prematureEvents int
	if err := tx.QueryRow(ctx, `select count(*) from webhook_events where tenant_id = $1 and event_name = 'recording.deleted'`, tenant.Bytes).Scan(&prematureEvents); err != nil {
		t.Fatal(err)
	}
	if prematureEvents != 0 {
		t.Fatalf("deletion webhooks before object cleanup = %d, want none", prematureEvents)
	}
	execCleanupFixture(t, tx, `update transcription_cleanup_jobs set due_at = now() - interval '1 minute' where recording_id = $1 and object_kind = 'recording_delete'`, fixture.recordingID.Bytes())
	if err := service.Delete(ctx, input.tenant, input.recording, "api_key:55555555-5555-4555-8555-555555555555"); err != nil {
		t.Fatalf("repeat delete recording: %v", err)
	}
	if _, err := runRecordingDeleteCleanup(t, tx, objects); err != nil {
		t.Fatalf("run recording delete cleanup: %v", err)
	}

	if len(store.objects) != 2 || store.objects[spaceAssetKey] == nil || store.objects[otherRecordingKey] == nil {
		remaining := make([]string, 0, len(store.objects))
		for key := range store.objects {
			remaining = append(remaining, key)
		}
		sort.Strings(remaining)
		t.Fatalf("objects after delete = %v, want only the live Space object and the other recording object", remaining)
	}
	deletedCount := len(store.deleted)
	wantDeleted := len(keys) - 2
	if deletedCount != wantDeleted {
		t.Fatalf("object delete calls = %d, want one for each of %d recording-owned keys: %v", deletedCount, wantDeleted, store.deleted)
	}

	var status, actor string
	var deletedAt, storageKey, metadata any
	if err := tx.QueryRow(ctx, `select status, deleted_by, deleted_at, storage_key, metadata from recordings where id = $1`, fixture.recordingID.Bytes()).Scan(&status, &actor, &deletedAt, &storageKey, &metadata); err != nil {
		t.Fatal(err)
	}
	if status != "deleted" || actor != "api_key:55555555-5555-4555-8555-555555555555" || deletedAt == nil || storageKey != nil || metadata != nil {
		t.Fatalf("tombstone = status:%q actor:%q deleted_at:%v storage_key:%v metadata:%v", status, actor, deletedAt, storageKey, metadata)
	}
	var transcriptArtifact *string
	var pipelineState string
	if err := tx.QueryRow(ctx, `select state from recording_pipelines where recording_id = $1`, fixture.recordingID.Bytes()).Scan(&pipelineState); err != nil {
		t.Fatal(err)
	}
	if pipelineState != "deleted" {
		t.Fatalf("pipeline state after delete = %q, want deleted", pipelineState)
	}
	var transcriptStatus string
	if err := tx.QueryRow(ctx, `select status, artifact_key from transcriptions where id = $1::uuid`, transcriptID.String()).Scan(&transcriptStatus, &transcriptArtifact); err != nil {
		t.Fatal(err)
	}
	if transcriptStatus != "deleted" || transcriptArtifact != nil {
		t.Fatalf("transcript tombstone = status:%q artifact:%v", transcriptStatus, transcriptArtifact)
	}

	for _, event := range []string{"recording.deleted"} {
		var events, deliveries int
		if err := tx.QueryRow(ctx, `select count(distinct event.id), count(delivery.id) from webhook_events event left join webhook_deliveries delivery on delivery.event_id = event.id where event.tenant_id = $1 and event.event_name = $2`, tenant.Bytes, event).Scan(&events, &deliveries); err != nil {
			t.Fatal(err)
		}
		if events != 1 || deliveries != 1 {
			t.Fatalf("%s events/deliveries = %d/%d, want exactly one after two deletes", event, events, deliveries)
		}
	}
	if _, err := repository.Get(ctx, tenantID, fixture.recordingID); err != recordings.ErrRecordingNotFound {
		t.Fatalf("public get after delete err = %v, want recording not found", err)
	}
	transcriptRepository := postgres.NewTranscriptRepositoryWithPool(sqlc.New(tx), nestedTransactor{tx})
	if _, err := transcriptRepository.Get(ctx, tenantID, transcriptID); err != transcripts.ErrTranscriptNotFound {
		t.Fatalf("transcript get after delete err = %v, want transcript not found", err)
	}
	page, err := pagination.NewPageRequest(10, nil)
	if err != nil {
		t.Fatal(err)
	}
	list, err := transcriptRepository.List(ctx, tenantID, fixture.recordingID, page)
	if err != nil {
		t.Fatal(err)
	}
	if len(list.Transcripts) != 0 {
		t.Fatalf("transcript list after delete returned %d rows, want none", len(list.Transcripts))
	}
	if _, _, err := transcriptRepository.Request(ctx, transcripts.RequestInput{TenantID: tenantID, RecordingID: fixture.recordingID, IdempotencyKey: "deleted-recording", AttemptLimit: 1, Now: time.Now().UTC()}); err != transcripts.ErrRecordingNotFound {
		t.Fatalf("transcript request after delete err = %v, want recording not found", err)
	}
	renderID, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	pipelineRepository := postgres.NewRecordingPipelineRepositoryWithQueriesAndTransactor(sqlc.New(tx), nestedTransactor{tx}, nil)
	if _, err := pipelineRepository.RequestExport(ctx, recordingpipeline.ExportInput{TenantID: tenantID, RecordingID: fixture.recordingID}, renderID); !errors.Is(err, recordingpipeline.ErrExportUnavailable) {
		t.Fatalf("export request after delete err = %v, want export unavailable", err)
	}
}

func TestRecordingDeleteScrubsPresentationContentRows(t *testing.T) {
	ctx := t.Context()
	tx, fixture := newAllocationCleanupFixture(t, false, "render")
	defer tx.Rollback(ctx)
	execCleanupFixture(t, tx, `update recording_jobs set state = 'succeeded', terminal_at = now(), lease_token = null, lease_owner = null, lease_expires_at = null where id = $1`, fixture.jobID.Bytes())
	var tenant pgtype.UUID
	if err := tx.QueryRow(ctx, `select tenant_id from recordings where id = $1`, fixture.recordingID.Bytes()).Scan(&tenant); err != nil {
		t.Fatal(err)
	}
	service := recordings.NewService(postgres.NewRecordingRepositoryWithPool(sqlc.New(tx), nestedTransactor{tx}))

	if err := service.Delete(ctx, utilities.IDFromBytes(tenant.Bytes), fixture.recordingID, "api_key:55555555-5555-4555-8555-555555555555"); err != nil {
		t.Fatalf("delete recording: %v", err)
	}

	var spaceName string
	var baselineFacts, baselineSnapshot []byte
	if err := tx.QueryRow(ctx, `select space_name, participant_facts::text, whiteboard_snapshot::text from recording_presentation_baselines where recording_id = $1`, fixture.recordingID.Bytes()).Scan(&spaceName, &baselineFacts, &baselineSnapshot); err != nil {
		t.Fatal(err)
	}
	if spaceName == "private space name" || string(baselineFacts) != "[]" || baselineSnapshot != nil {
		t.Fatalf("baseline content after delete = space:%q facts:%s snapshot:%s", spaceName, baselineFacts, baselineSnapshot)
	}
	var controlEvents, sourceFacts, chatMessages, whiteboardEvents []byte
	if err := tx.QueryRow(ctx, `select episode_control_events::text, participant_facts::text, initial_chat_messages::text, whiteboard_events::text from recording_presentation_sources where recording_id = $1`, fixture.recordingID.Bytes()).Scan(&controlEvents, &sourceFacts, &chatMessages, &whiteboardEvents); err != nil {
		t.Fatal(err)
	}
	if string(controlEvents) != "[]" || string(sourceFacts) != "[]" || string(chatMessages) != "[]" || string(whiteboardEvents) != "[]" {
		t.Fatalf("source content after delete = control:%s participants:%s chat:%s whiteboard:%s", controlEvents, sourceFacts, chatMessages, whiteboardEvents)
	}
	var reactionRows int
	if err := tx.QueryRow(ctx, `select count(*) from recording_presentation_reactions where recording_id = $1`, fixture.recordingID.Bytes()).Scan(&reactionRows); err != nil {
		t.Fatal(err)
	}
	if reactionRows != 0 {
		t.Fatalf("presentation reaction rows after delete = %d, want none", reactionRows)
	}
}

func TestRecordingDeleteErasesScreenAnnotations(t *testing.T) {
	ctx := t.Context()
	tx, fixture := newAllocationCleanupFixture(t, false, "render")
	defer tx.Rollback(ctx)
	execCleanupFixture(t, tx, `update recording_jobs set state = 'succeeded', terminal_at = now(), lease_token = null, lease_owner = null, lease_expires_at = null where id = $1`, fixture.jobID.Bytes())
	execCleanupFixture(t, tx, `update recording_pipelines set state = 'committed' where recording_id = $1`, fixture.recordingID.Bytes())
	var tenant, space, episode pgtype.UUID
	if err := tx.QueryRow(ctx, `select tenant_id, space_id, episode_id from recordings where id = $1`, fixture.recordingID.Bytes()).Scan(&tenant, &space, &episode); err != nil {
		t.Fatal(err)
	}
	layerID, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	execCleanupFixture(t, tx, `insert into recording_screen_annotation_layers (
		tenant_id, space_id, episode_id, recording_id, capture_epoch, layer_id,
		publication_id, sharer_generation, layer, initial_at_ms, initial_revision, initial_paused, initial_marks
	) values ($1, $2, $3, $4, $5, $6, 'screen', 1, '{"kind":"screen"}'::jsonb, 10, 0, false, '[{"pen":"secret drawing"}]'::jsonb)`,
		tenant.Bytes, space.Bytes, episode.Bytes, fixture.recordingID.Bytes(), fixture.captureEpoch, layerID.Bytes())
	execCleanupFixture(t, tx, `insert into recording_screen_annotation_changes (
		tenant_id, space_id, episode_id, recording_id, capture_epoch, layer_id, revision, at_ms, change
	) values ($1, $2, $3, $4, $5, $6, 1, 20, '{"stroke":"secret edit history"}'::jsonb)`,
		tenant.Bytes, space.Bytes, episode.Bytes, fixture.recordingID.Bytes(), fixture.captureEpoch, layerID.Bytes())
	var before int
	if err := tx.QueryRow(ctx, `select (select count(*) from recording_screen_annotation_layers where recording_id = $1) + (select count(*) from recording_screen_annotation_changes where recording_id = $1) + (select count(*) from recording_screen_annotation_budgets where recording_id = $1)`, fixture.recordingID.Bytes()).Scan(&before); err != nil {
		t.Fatal(err)
	}
	if before != 3 {
		t.Fatalf("annotation fixture rows before delete = %d, want layer, change, and budget", before)
	}

	service := recordings.NewService(postgres.NewRecordingRepositoryWithPool(sqlc.New(tx), nestedTransactor{tx}))
	if err := service.Delete(ctx, utilities.IDFromBytes(tenant.Bytes), fixture.recordingID, "api_key:55555555-5555-4555-8555-555555555555"); err != nil {
		t.Fatalf("delete annotated recording: %v", err)
	}

	var layers, changes, budgets int
	if err := tx.QueryRow(ctx, `select
		(select count(*) from recording_screen_annotation_layers where recording_id = $1),
		(select count(*) from recording_screen_annotation_changes where recording_id = $1),
		(select count(*) from recording_screen_annotation_budgets where recording_id = $1)`, fixture.recordingID.Bytes()).Scan(&layers, &changes, &budgets); err != nil {
		t.Fatal(err)
	}
	if layers != 0 || changes != 0 || budgets != 0 {
		t.Fatalf("screen annotation rows after delete = layers:%d changes:%d budgets:%d, want none", layers, changes, budgets)
	}
}

func TestRecordingDeleteWithoutObjectsPublishesInTombstoneTransaction(t *testing.T) {
	ctx := t.Context()
	tx, fixture := newAllocationCleanupFixtureWithMode(t, false, "render", "on_demand", false)
	defer tx.Rollback(ctx)
	execCleanupFixture(t, tx, `update recording_jobs set state = 'succeeded', terminal_at = now(), lease_token = null, lease_owner = null, lease_expires_at = null where id = $1`, fixture.jobID.Bytes())
	var tenant pgtype.UUID
	if err := tx.QueryRow(ctx, `select tenant_id from recordings where id = $1`, fixture.recordingID.Bytes()).Scan(&tenant); err != nil {
		t.Fatal(err)
	}
	tenantID := utilities.IDFromBytes(tenant.Bytes)
	execCleanupFixture(t, tx, `insert into webhook_endpoints (id, tenant_id, name, enabled, revision, current_target_revision, current_secret_ciphertext) values (gen_random_uuid(), $1, 'delete subscriber', true, 1, 1, '\x01')`, tenant.Bytes)
	execCleanupFixture(t, tx, `insert into webhook_endpoint_revisions (id, tenant_id, endpoint_id, revision, url_ciphertext, url_redacted, api_version, event_types)
		select gen_random_uuid(), tenant_id, id, 1, '\x01', 'https://subscriber.invalid', 1, array['recording.deleted'] from webhook_endpoints where tenant_id = $1`, tenant.Bytes)

	service := recordings.NewService(postgres.NewRecordingRepositoryWithPool(sqlc.New(tx), nestedTransactor{tx}))
	if err := service.Delete(ctx, tenantID, fixture.recordingID, "api_key:55555555-5555-4555-8555-555555555555"); err != nil {
		t.Fatalf("delete recording without objects: %v", err)
	}
	var events, deliveries, cleanupJobs int
	if err := tx.QueryRow(ctx, `select count(distinct event.id), count(delivery.id) from webhook_events event left join webhook_deliveries delivery on delivery.event_id = event.id where event.tenant_id = $1 and event.event_name = 'recording.deleted'`, tenant.Bytes).Scan(&events, &deliveries); err != nil {
		t.Fatal(err)
	}
	if events != 1 || deliveries != 1 {
		t.Fatalf("recording.deleted events/deliveries after first delete = %d/%d, want exactly one", events, deliveries)
	}
	var sameCommit bool
	if err := tx.QueryRow(ctx, `select event.xmin = recording.xmin from webhook_events event, recordings recording where event.tenant_id = $1 and event.event_name = 'recording.deleted' and recording.id = $2`, tenant.Bytes, fixture.recordingID.Bytes()).Scan(&sameCommit); err != nil {
		t.Fatal(err)
	}
	if !sameCommit {
		t.Fatal("recording.deleted was not written by the tombstone transaction")
	}
	if err := tx.QueryRow(ctx, `select count(*) from transcription_cleanup_jobs where recording_id = $1 and object_kind = 'recording_delete'`, fixture.recordingID.Bytes()).Scan(&cleanupJobs); err != nil {
		t.Fatal(err)
	}
	if cleanupJobs != 0 {
		t.Fatalf("recording delete cleanup rows without objects = %d, want none", cleanupJobs)
	}
}
