package postgres_test

import (
	"context"
	"crypto/sha256"
	"errors"
	"os"
	"sort"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/pagination"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/recordings"
	"github.com/q9labs/chalk/apps/api/internal/transcripts"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type recordingDeleteObjectFake struct {
	objects  map[string][]byte
	deleted  []string
	failures map[string]error
}

func newRecordingDeleteObjectFake(keys ...string) *recordingDeleteObjectFake {
	fake := &recordingDeleteObjectFake{objects: map[string][]byte{}}
	for _, key := range keys {
		fake.objects[key] = []byte("object")
	}
	return fake
}

func (f *recordingDeleteObjectFake) DeleteObject(_ context.Context, key string) error {
	if err, fail := f.failures[key]; fail {
		return err
	}
	f.deleted = append(f.deleted, key)
	if _, ok := f.objects[key]; !ok {
		return objectstorage.ErrObjectNotFound
	}
	delete(f.objects, key)
	return nil
}

func (f *recordingDeleteObjectFake) PutObject(context.Context, objectstorage.PutObjectInput) (objectstorage.Object, error) {
	return objectstorage.Object{}, objectstorage.ErrStoreUnavailable
}
func (f *recordingDeleteObjectFake) GetObject(context.Context, string) (objectstorage.ObjectReader, error) {
	return objectstorage.ObjectReader{}, objectstorage.ErrStoreUnavailable
}
func (f *recordingDeleteObjectFake) InspectObject(context.Context, string) (objectstorage.ObjectFacts, error) {
	return objectstorage.ObjectFacts{}, objectstorage.ErrStoreUnavailable
}
func (f *recordingDeleteObjectFake) CreateUploadURL(context.Context, objectstorage.CreateUploadURLInput) (objectstorage.SignedURL, error) {
	return objectstorage.SignedURL{}, objectstorage.ErrStoreUnavailable
}
func (f *recordingDeleteObjectFake) CreateDownloadURL(context.Context, objectstorage.CreateDownloadURLInput) (objectstorage.SignedURL, error) {
	return objectstorage.SignedURL{}, objectstorage.ErrStoreUnavailable
}
func (f *recordingDeleteObjectFake) CreateDeleteURL(context.Context, objectstorage.CreateDeleteURLInput) (objectstorage.SignedURL, error) {
	return objectstorage.SignedURL{}, objectstorage.ErrStoreUnavailable
}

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
		select gen_random_uuid(), tenant_id, id, 1, '\x01', 'https://subscriber.invalid', 1, array['recording.deleted', 'transcript.deleted'] from webhook_endpoints where tenant_id = $1`, tenant.Bytes)

	ownedKeys := []string{exportKey, transcriptKey, "fixtures/presentation.json", "fixtures/assets.json", fixture.sourceKey,
		bundleKey, bundleAllocationKey, ownedAssetKey, sourceChunkKey, transcriptChunkSourceKey, transcriptChunkResultKey, transcriptFinalResultKey, transcriptChunkDeadLetterKey, cleanupOnlyKey}
	keys := append(append(append([]string{}, ownedKeys...), spaceAssetKey, otherRecordingKey), fixture.orphanKeys...)
	store := newRecordingDeleteObjectFake(keys...)
	objects := objectstorage.NewService(store)
	repository := postgres.NewRecordingRepositoryWithPool(sqlc.New(tx), nestedTransactor{tx})
	service := recordings.NewService(repository).WithObjectDeleter(objects)
	input := struct {
		tenant, recording utilities.ID
	}{tenantID, fixture.recordingID}

	if err := service.Delete(ctx, input.tenant, input.recording, "api_key:55555555-5555-4555-8555-555555555555"); err != nil {
		t.Fatalf("delete recording: %v", err)
	}
	execCleanupFixture(t, tx, `update transcription_cleanup_jobs set due_at = now() - interval '1 minute' where recording_id = $1 and object_kind = 'recording_delete'`, fixture.recordingID.Bytes())
	if err := service.Delete(ctx, input.tenant, input.recording, "api_key:55555555-5555-4555-8555-555555555555"); err != nil {
		t.Fatalf("repeat delete recording: %v", err)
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

	for _, event := range []string{"recording.deleted", "transcript.deleted"} {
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

func TestRecordingDeleteRejectsActiveWorkWithoutDeletingObjects(t *testing.T) {
	ctx := t.Context()
	tx, fixture := newAllocationCleanupFixture(t, false, "render")
	defer tx.Rollback(ctx)
	var tenant pgtype.UUID
	if err := tx.QueryRow(ctx, `select tenant_id from recordings where id = $1`, fixture.recordingID.Bytes()).Scan(&tenant); err != nil {
		t.Fatal(err)
	}
	store := newRecordingDeleteObjectFake(fixture.orphanKeys...)
	objects := objectstorage.NewService(store)
	repository := postgres.NewRecordingRepositoryWithPool(sqlc.New(tx), nestedTransactor{tx})
	service := recordings.NewService(repository).WithObjectDeleter(objects)
	err := service.Delete(ctx, utilities.IDFromBytes(tenant.Bytes), fixture.recordingID, "api_key:55555555-5555-4555-8555-555555555555")
	if err != recordings.ErrRecordingDeleteConflict {
		t.Fatalf("delete err = %v, want delete conflict", err)
	}
	if len(store.deleted) != 0 || len(store.objects) != len(fixture.orphanKeys) {
		t.Fatalf("active delete touched objects: deleted=%v remaining=%v", store.deleted, store.objects)
	}
	var status string
	if err := tx.QueryRow(ctx, `select status from recordings where id = $1`, fixture.recordingID.Bytes()).Scan(&status); err != nil {
		t.Fatal(err)
	}
	if status != "completed" {
		t.Fatalf("recording status = %q, want unchanged completed", status)
	}
}

func TestRecordingDeleteRetryAfterPartialObjectDeletion(t *testing.T) {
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
	store := newRecordingDeleteObjectFake(fixture.orphanKeys...)
	store.failures = map[string]error{fixture.orphanKeys[1]: objectstorage.ErrStoreUnavailable}
	objects := objectstorage.NewService(store)
	repository := postgres.NewRecordingRepositoryWithPool(sqlc.New(tx), nestedTransactor{tx})
	service := recordings.NewService(repository).WithObjectDeleter(objects)

	if err := service.Delete(ctx, tenantID, fixture.recordingID, "api_key:55555555-5555-4555-8555-555555555555"); err != nil {
		t.Fatalf("tombstone delete: %v", err)
	}
	execCleanupFixture(t, tx, `update transcription_cleanup_jobs set due_at = now() - interval '1 minute' where recording_id = $1 and object_kind = 'recording_delete'`, fixture.recordingID.Bytes())
	err := service.Delete(ctx, tenantID, fixture.recordingID, "api_key:55555555-5555-4555-8555-555555555555")
	if err == nil || errors.Is(err, objectstorage.ErrObjectNotFound) {
		t.Fatalf("first cleanup err = %v, want injected storage failure", err)
	}
	var status string
	if err := tx.QueryRow(ctx, `select status from recordings where id = $1`, fixture.recordingID.Bytes()).Scan(&status); err != nil {
		t.Fatal(err)
	}
	if status != "deleted" {
		t.Fatalf("status after failed post-commit object cleanup = %q, want deleted tombstone", status)
	}
	if _, present := store.objects[fixture.orphanKeys[1]]; !present {
		t.Fatalf("injected failure key was deleted anyway: deleted=%v", store.deleted)
	}
	var unfinished int
	if err := tx.QueryRow(ctx, `select count(*) from transcription_cleanup_jobs where recording_id = $1 and object_kind = 'recording_delete' and state <> 'completed'`, fixture.recordingID.Bytes()).Scan(&unfinished); err != nil {
		t.Fatal(err)
	}
	if unfinished == 0 {
		t.Fatal("failed object cleanup left no durable cleanup jobs")
	}

	store.failures = nil
	if err := service.Delete(ctx, tenantID, fixture.recordingID, "api_key:55555555-5555-4555-8555-555555555555"); err != nil {
		t.Fatalf("retry delete after partial object deletion: %v", err)
	}
	if len(store.objects) != 0 {
		t.Fatalf("objects remain after retry: %v", store.objects)
	}
	if err := tx.QueryRow(ctx, `select count(*) from transcription_cleanup_jobs where recording_id = $1 and object_kind = 'recording_delete' and state <> 'completed'`, fixture.recordingID.Bytes()).Scan(&unfinished); err != nil {
		t.Fatal(err)
	}
	if unfinished != 0 {
		t.Fatalf("unfinished cleanup jobs after retry = %d, want none", unfinished)
	}
}

func TestRecordingDeleteSerializeExportAdmission(t *testing.T) {
	testRecordingDeleteAdmissionRace(t, func(ctx context.Context, pool *pgxpool.Pool, tenantID, recordingID utilities.ID) error {
		renderID, err := utilities.NewID()
		if err != nil {
			t.Fatal(err)
		}
		_, err = postgres.NewRecordingPipelineRepositoryWithPool(pool).RequestExport(ctx, recordingpipeline.ExportInput{TenantID: tenantID, RecordingID: recordingID}, renderID)
		return err
	}, recordingpipeline.ErrExportUnavailable)
}

func TestRecordingDeleteSerializeTranscriptionAdmission(t *testing.T) {
	testRecordingDeleteAdmissionRace(t, func(ctx context.Context, pool *pgxpool.Pool, tenantID, recordingID utilities.ID) error {
		_, _, err := postgres.NewTranscriptRepositoryWithPool(sqlc.New(pool), pool).Request(ctx, transcripts.RequestInput{
			TenantID: tenantID, RecordingID: recordingID, IdempotencyKey: "delete-race-" + recordingID.String(), AttemptLimit: 1, Now: time.Now().UTC(),
		})
		return err
	}, transcripts.ErrRecordingNotFound)
}

func testRecordingDeleteAdmissionRace(t *testing.T, admit func(context.Context, *pgxpool.Pool, utilities.ID, utilities.ID) error, want error) {
	t.Helper()
	ctx := t.Context()
	tx, fixture := newAllocationCleanupFixture(t, false, "render")
	execCleanupFixture(t, tx, `update recording_jobs set state = 'succeeded', terminal_at = now(), lease_token = null, lease_owner = null, lease_expires_at = null where id = $1`, fixture.jobID.Bytes())
	execCleanupFixture(t, tx, `update recording_pipelines set state = 'committed' where recording_id = $1`, fixture.recordingID.Bytes())
	var tenant pgtype.UUID
	if err := tx.QueryRow(ctx, `select tenant_id from recordings where id = $1`, fixture.recordingID.Bytes()).Scan(&tenant); err != nil {
		t.Fatal(err)
	}
	tenantID := utilities.IDFromBytes(tenant.Bytes)
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("commit race fixture: %v", err)
	}

	databaseURL := os.Getenv(config.DatabaseURL)
	if databaseURL == "" {
		databaseURL = config.DefaultDatabaseURL
	}
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatalf("open race database: %v", err)
	}
	defer pool.Close()
	lockConn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire lifecycle lock connection: %v", err)
	}
	defer lockConn.Release()
	lockTx, err := lockConn.Begin(ctx)
	if err != nil {
		t.Fatalf("begin lifecycle lock transaction: %v", err)
	}
	defer lockTx.Rollback(ctx)
	if _, err := lockTx.Exec(ctx, `select pg_advisory_xact_lock(hashtextextended('recording-lifecycle:' || $1::text, 0))`, fixture.recordingID.String()); err != nil {
		t.Fatalf("take recording lifecycle lock: %v", err)
	}

	admissionResult := make(chan error, 1)
	go func() {
		admissionResult <- admit(ctx, pool, tenantID, fixture.recordingID)
	}()
	deadline := time.Now().Add(2 * time.Second)
	for {
		var waiters int
		if err := pool.QueryRow(ctx, `select count(*) from pg_locks where locktype = 'advisory' and not granted`).Scan(&waiters); err != nil {
			t.Fatalf("inspect advisory lock waiters: %v", err)
		}
		if waiters > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("admission did not reach the recording lifecycle lock")
		}
		time.Sleep(2 * time.Millisecond)
	}

	store := newRecordingDeleteObjectFake()
	objects := objectstorage.NewService(store)
	repository := postgres.NewRecordingRepositoryWithPool(sqlc.New(lockTx), nestedTransactor{lockTx})
	service := recordings.NewService(repository).WithObjectDeleter(objects)
	if err := service.Delete(ctx, tenantID, fixture.recordingID, "api_key:55555555-5555-4555-8555-555555555555"); err != nil {
		t.Fatalf("delete while admission waits: %v", err)
	}
	if err := lockTx.Commit(ctx); err != nil {
		t.Fatalf("commit delete while admission waits: %v", err)
	}
	if err := <-admissionResult; !errors.Is(err, want) {
		t.Fatalf("admission after delete err = %v, want %v", err, want)
	}
}

func TestRecordingDeleteAllowsPendingCaptureComplete(t *testing.T) {
	ctx := t.Context()
	tx, fixture := newAllocationCleanupFixture(t, false, "render")
	defer tx.Rollback(ctx)
	execCleanupFixture(t, tx, `update recording_jobs set state = 'succeeded', terminal_at = now(), lease_token = null, lease_owner = null, lease_expires_at = null where id = $1`, fixture.jobID.Bytes())
	execCleanupFixture(t, tx, `update recordings set status = 'pending' where id = $1`, fixture.recordingID.Bytes())
	var tenant pgtype.UUID
	if err := tx.QueryRow(ctx, `select tenant_id from recordings where id = $1`, fixture.recordingID.Bytes()).Scan(&tenant); err != nil {
		t.Fatal(err)
	}
	store := newRecordingDeleteObjectFake(fixture.orphanKeys...)
	service := recordings.NewService(postgres.NewRecordingRepositoryWithPool(sqlc.New(tx), nestedTransactor{tx})).WithObjectDeleter(objectstorage.NewService(store))
	if err := service.Delete(ctx, utilities.IDFromBytes(tenant.Bytes), fixture.recordingID, "api_key:55555555-5555-4555-8555-555555555555"); err != nil {
		t.Fatalf("delete pending capture_complete recording: %v", err)
	}
	var status, pipeline string
	if err := tx.QueryRow(ctx, `select recordings.status, recording_pipelines.state from recordings join recording_pipelines on recording_pipelines.recording_id = recordings.id where recordings.id = $1`, fixture.recordingID.Bytes()).Scan(&status, &pipeline); err != nil {
		t.Fatal(err)
	}
	if status != "deleted" || pipeline != "deleted" {
		t.Fatalf("recording/pipeline after delete = %q/%q, want deleted/deleted", status, pipeline)
	}
}

func TestRecordingDeleteWaitsForWriteDrainBeforeDeletingRecreatedObjects(t *testing.T) {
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
	recreatedKey := fixture.orphanKeys[0]
	store := newRecordingDeleteObjectFake(fixture.orphanKeys...)
	delete(store.objects, recreatedKey)
	service := recordings.NewService(postgres.NewRecordingRepositoryWithPool(sqlc.New(tx), nestedTransactor{tx})).WithObjectDeleter(objectstorage.NewService(store))

	if err := service.Delete(ctx, tenantID, fixture.recordingID, "api_key:55555555-5555-4555-8555-555555555555"); err != nil {
		t.Fatalf("delete with outstanding write grants: %v", err)
	}
	if len(store.deleted) != 0 {
		t.Fatalf("objects deleted before write grants drained: %v", store.deleted)
	}
	var status string
	var queued int
	if err := tx.QueryRow(ctx, `select (select status from recordings where id = $1), (select count(*) from transcription_cleanup_jobs where recording_id = $1 and object_kind = 'recording_delete' and state <> 'completed')`, fixture.recordingID.Bytes()).Scan(&status, &queued); err != nil {
		t.Fatal(err)
	}
	if status != "deleted" || queued == 0 {
		t.Fatalf("after first delete status/queued = %q/%d, want deleted with queued objects", status, queued)
	}

	// A worker whose PUT grant was issued before the tombstone can still recreate the
	// object until that grant expires. The queued cleanup must remove the recreated bytes.
	store.objects[recreatedKey] = []byte("recreated after delete")
	execCleanupFixture(t, tx, `update transcription_cleanup_jobs set due_at = now() - interval '1 minute', state = 'pending', lease_token_hash = null, lease_owner = null, lease_expires_at = null where recording_id = $1 and object_kind = 'recording_delete'`, fixture.recordingID.Bytes())
	if err := service.Delete(ctx, tenantID, fixture.recordingID, "api_key:55555555-5555-4555-8555-555555555555"); err != nil {
		t.Fatalf("retry delete after write drain: %v", err)
	}
	if len(store.objects) != 0 {
		t.Fatalf("objects remain after drained cleanup: %v", store.objects)
	}
}

func TestTranscriptRequestReplayAfterRecordingDeleteReturnsTombstone(t *testing.T) {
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
	digest := sha256.Sum256([]byte("replay source chunk"))
	execCleanupFixture(t, tx, `insert into tenant_artifact_policies (tenant_id) values ($1)`, tenant.Bytes)
	execCleanupFixture(t, tx, `insert into recording_transcription_source_chunks (id, recording_id, tenant_id, chunk_index, generation, start_ms, end_ms, identity_kind, track_class, storage_key, checksum, size, content_type, source_start_ms, source_end_ms)
		values (gen_random_uuid(), $1, $2, 0, 1, 0, 1000, 'shared', 'system-audio', $3, $4, 1, 'audio/flac', 0, 1000)`, fixture.recordingID.Bytes(), tenant.Bytes, "fixtures/replay-source.flac", digest[:])
	transcriptRepository := postgres.NewTranscriptRepositoryWithPool(sqlc.New(tx), nestedTransactor{tx})
	input := transcripts.RequestInput{TenantID: tenantID, RecordingID: fixture.recordingID, IdempotencyKey: "replay-after-delete", AttemptLimit: 1, Now: time.Now().UTC()}
	initialTranscript, initialJob, err := transcriptRepository.Request(ctx, input)
	if err != nil {
		t.Fatalf("initial transcript request: %v", err)
	}
	execCleanupFixture(t, tx, `update artifact_jobs set state = 'completed', terminal_at = now(), updated_at = now() - interval '30 minutes', lease_token_hash = null, lease_owner = null, lease_expires_at = null where recording_id = $1`, fixture.recordingID.Bytes())

	service := recordings.NewService(postgres.NewRecordingRepositoryWithPool(sqlc.New(tx), nestedTransactor{tx})).WithObjectDeleter(objectstorage.NewService(newRecordingDeleteObjectFake()))
	if err := service.Delete(ctx, tenantID, fixture.recordingID, "api_key:55555555-5555-4555-8555-555555555555"); err != nil {
		t.Fatalf("delete recording: %v", err)
	}
	replayedTranscript, replayedJob, err := transcriptRepository.Request(ctx, input)
	if err != nil {
		t.Fatalf("replayed transcript request after delete: %v", err)
	}
	if replayedTranscript.ID != initialTranscript.ID || replayedJob.ID != initialJob.ID || replayedTranscript.Status != "deleted" {
		t.Fatalf("replay = transcript %s status %q job %s, want tombstone %s job %s", replayedTranscript.ID, replayedTranscript.Status, replayedJob.ID, initialTranscript.ID, initialJob.ID)
	}
}

func TestRecordingDeleteAndTranscriptionRetentionConcurrent(t *testing.T) {
	ctx := t.Context()
	tx, fixture := newAllocationCleanupFixture(t, false, "render")
	execCleanupFixture(t, tx, `update recording_jobs set state = 'succeeded', terminal_at = now(), lease_token = null, lease_owner = null, lease_expires_at = null where id = $1`, fixture.jobID.Bytes())
	execCleanupFixture(t, tx, `update recording_pipelines set state = 'committed' where recording_id = $1`, fixture.recordingID.Bytes())
	execCleanupFixture(t, tx, `update recording_transcription_sources set status = 'cleanup_pending', cleanup_due_at = now() - interval '1 minute' where recording_id = $1`, fixture.recordingID.Bytes())
	var tenant pgtype.UUID
	if err := tx.QueryRow(ctx, `select tenant_id from recordings where id = $1`, fixture.recordingID.Bytes()).Scan(&tenant); err != nil {
		t.Fatal(err)
	}
	tenantID := utilities.IDFromBytes(tenant.Bytes)
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("commit retention race fixture: %v", err)
	}

	databaseURL := os.Getenv(config.DatabaseURL)
	if databaseURL == "" {
		databaseURL = config.DefaultDatabaseURL
	}
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatalf("open retention race database: %v", err)
	}
	defer pool.Close()

	deleteResult := make(chan error, 1)
	retentionResult := make(chan error, 1)
	go func() {
		store := newRecordingDeleteObjectFake()
		service := recordings.NewService(postgres.NewRecordingRepositoryWithPool(sqlc.New(pool), pool)).WithObjectDeleter(objectstorage.NewService(store))
		deleteResult <- service.Delete(ctx, tenantID, fixture.recordingID, "api_key:55555555-5555-4555-8555-555555555555")
	}()
	go func() {
		repository := postgres.NewTranscriptRepositoryWithPool(sqlc.New(pool), pool)
		_, _, err := repository.ClaimCleanup(ctx, transcripts.CleanupClaimInput{Owner: "retention-race", LeaseDuration: time.Minute, Now: time.Now().UTC()})
		if errors.Is(err, transcripts.ErrNoClaimableJob) {
			err = nil
		}
		retentionResult <- err
	}()

	deadline := time.After(5 * time.Second)
	for pending := 2; pending > 0; pending-- {
		select {
		case err := <-deleteResult:
			if err != nil {
				t.Fatalf("delete concurrent with retention: %v", err)
			}
		case err := <-retentionResult:
			if err != nil {
				t.Fatalf("retention concurrent with delete: %v", err)
			}
		case <-deadline:
			t.Fatal("delete and retention did not finish together; possible lock-order deadlock")
		}
	}
}
