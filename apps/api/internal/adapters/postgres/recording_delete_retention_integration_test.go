package postgres_test

import (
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
	"github.com/q9labs/chalk/apps/api/internal/recordings"
	"github.com/q9labs/chalk/apps/api/internal/transcripts"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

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
