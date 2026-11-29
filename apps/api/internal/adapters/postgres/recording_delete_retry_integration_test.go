package postgres_test

import (
	"errors"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/recordings"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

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
