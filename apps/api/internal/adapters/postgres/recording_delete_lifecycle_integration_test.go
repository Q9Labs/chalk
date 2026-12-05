package postgres_test

import (
	"context"
	"crypto/sha256"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/recordings"
	"github.com/q9labs/chalk/apps/api/internal/transcripts"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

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

func TestRecordingDeleteAllowsCompletedLegacyRecordingWithoutPipeline(t *testing.T) {
	ctx := t.Context()
	tx, fixture := newAllocationCleanupFixture(t, false, "render")
	defer tx.Rollback(ctx)
	execCleanupFixture(t, tx, `update recording_jobs set state = 'succeeded', terminal_at = now(), lease_token = null, lease_owner = null, lease_expires_at = null where id = $1`, fixture.jobID.Bytes())
	execCleanupFixture(t, tx, `delete from recording_pipelines where recording_id = $1`, fixture.recordingID.Bytes())
	var tenant pgtype.UUID
	if err := tx.QueryRow(ctx, `select tenant_id from recordings where id = $1`, fixture.recordingID.Bytes()).Scan(&tenant); err != nil {
		t.Fatal(err)
	}
	store := newRecordingDeleteObjectFake(fixture.orphanKeys...)
	service := recordings.NewService(postgres.NewRecordingRepositoryWithPool(sqlc.New(tx), nestedTransactor{tx})).WithObjectDeleter(objectstorage.NewService(store))
	if err := service.Delete(ctx, utilities.IDFromBytes(tenant.Bytes), fixture.recordingID, "api_key:55555555-5555-4555-8555-555555555555"); err != nil {
		t.Fatalf("delete completed legacy recording without pipeline: %v", err)
	}
	var status string
	if err := tx.QueryRow(ctx, `select status from recordings where id = $1`, fixture.recordingID.Bytes()).Scan(&status); err != nil {
		t.Fatal(err)
	}
	if status != "deleted" {
		t.Fatalf("legacy recording status after delete = %q, want deleted", status)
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

func TestRecordingDeleteDoesNotDeadlockTranscriptionRetention(t *testing.T) {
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
		t.Fatalf("commit retention lock fixture: %v", err)
	}
	databaseURL := os.Getenv(config.DatabaseURL)
	if databaseURL == "" {
		databaseURL = config.DefaultDatabaseURL
	}
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatalf("open retention lock database: %v", err)
	}
	defer pool.Close()
	retentionConn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire retention connection: %v", err)
	}
	defer retentionConn.Release()
	retentionTx, err := retentionConn.Begin(ctx)
	if err != nil {
		t.Fatalf("begin retention transaction: %v", err)
	}
	defer retentionTx.Rollback(ctx)
	if _, err := retentionTx.Exec(ctx, `select recording_id from recording_transcription_sources where recording_id = $1 for update`, fixture.recordingID.Bytes()); err != nil {
		t.Fatalf("lock transcription source as retention: %v", err)
	}

	deleteResult := make(chan error, 1)
	go func() {
		store := newRecordingDeleteObjectFake()
		service := recordings.NewService(postgres.NewRecordingRepositoryWithPool(sqlc.New(pool), pool)).WithObjectDeleter(objectstorage.NewService(store))
		deleteResult <- service.Delete(ctx, tenantID, fixture.recordingID, "api_key:55555555-5555-4555-8555-555555555555")
	}()
	deadline := time.Now().Add(2 * time.Second)
	for {
		select {
		case err := <-deleteResult:
			t.Fatalf("delete finished before reaching the transcription source lock: %v", err)
		default:
		}
		var waiters int
		if err := pool.QueryRow(ctx, `select count(*) from pg_stat_activity where wait_event_type = 'Lock' and query like '%LockRecordingTranscriptionSourceForDelete%'`).Scan(&waiters); err != nil {
			t.Fatalf("inspect transcription source lock waiters: %v", err)
		}
		if waiters > 0 {
			break
		}
		if time.Now().After(deadline) {
			rows, _ := pool.Query(ctx, `select wait_event_type, coalesce(wait_event, ''), query from pg_stat_activity where pid <> pg_backend_pid() and state is not null`)
			defer rows.Close()
			var activity string
			for rows.Next() {
				var kind, event, query string
				_ = rows.Scan(&kind, &event, &query)
				activity += kind + "/" + event + ": " + query + "\n"
			}
			t.Fatalf("delete did not reach the transcription source lock; activity:\n%s", activity)
		}
		time.Sleep(2 * time.Millisecond)
	}

	insertResult := make(chan error, 1)
	go func() {
		_, err := retentionTx.Exec(ctx, `insert into transcription_cleanup_jobs (id, tenant_id, recording_id, transcript_id, object_key, object_kind, due_at) values (gen_random_uuid(), $1, $2, null, $3, 'source_manifest', now())`, tenant.Bytes, fixture.recordingID.Bytes(), "fixtures/retention-lock-"+fixture.recordingID.String()+".json")
		insertResult <- err
	}()
	select {
	case err := <-insertResult:
		if err != nil {
			t.Fatalf("retention cleanup insert behind delete: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("retention cleanup insert stayed blocked behind delete")
	}
	if err := retentionTx.Commit(ctx); err != nil {
		t.Fatalf("commit retention cleanup insert: %v", err)
	}
	select {
	case err := <-deleteResult:
		if err != nil {
			t.Fatalf("delete behind retention source lock: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("delete stayed blocked behind retention source lock")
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
