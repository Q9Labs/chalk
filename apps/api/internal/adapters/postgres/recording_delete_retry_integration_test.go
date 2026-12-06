package postgres_test

import (
	"crypto/sha256"
	"errors"
	"testing"
	"time"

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
	repository := postgres.NewRecordingRepositoryWithPool(sqlc.New(tx), nestedTransactor{tx})
	service := recordings.NewService(repository)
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

func TestRecordingDeleteCrossTenantReturnsNotFound(t *testing.T) {
	ctx := t.Context()
	tx, fixture := newAllocationCleanupFixture(t, false, "render")
	defer tx.Rollback(ctx)
	otherTenantID, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	execCleanupFixture(t, tx, `insert into tenants (id, name) values ($1, $2)`, otherTenantID.Bytes(), "recording delete other tenant")
	store := newRecordingDeleteObjectFake(fixture.orphanKeys...)
	service := recordings.NewService(postgres.NewRecordingRepositoryWithPool(sqlc.New(tx), nestedTransactor{tx}))

	err = service.Delete(ctx, otherTenantID, fixture.recordingID, "api_key:55555555-5555-4555-8555-555555555555")
	if !errors.Is(err, recordings.ErrRecordingNotFound) {
		t.Fatalf("cross-tenant delete err = %v, want recording not found", err)
	}
	if len(store.deleted) != 0 {
		t.Fatalf("cross-tenant delete touched objects: %v", store.deleted)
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
	recordingPrefix := "tenants/" + tenantID.String() + "/recordings/" + fixture.recordingID.String() + "/"
	firstKey := recordingPrefix + "capture/first.object"
	failedKey := recordingPrefix + "capture/failed.object"
	store := newRecordingDeleteObjectFake(firstKey, failedKey)
	store.failures = map[string]error{failedKey: objectstorage.ErrStoreUnavailable}
	objects := objectstorage.NewService(store)
	repository := postgres.NewRecordingRepositoryWithPool(sqlc.New(tx), nestedTransactor{tx})
	service := recordings.NewService(repository)

	if err := service.Delete(ctx, tenantID, fixture.recordingID, "api_key:55555555-5555-4555-8555-555555555555"); err != nil {
		t.Fatalf("tombstone delete: %v", err)
	}
	execCleanupFixture(t, tx, `update transcription_cleanup_jobs set due_at = now() - interval '1 minute' where recording_id = $1 and object_kind = 'recording_delete'`, fixture.recordingID.Bytes())
	if _, err := runRecordingDeleteCleanup(t, tx, objects); err == nil {
		t.Fatal("first cleanup succeeded despite the injected storage failure")
	}
	var status string
	if err := tx.QueryRow(ctx, `select status from recordings where id = $1`, fixture.recordingID.Bytes()).Scan(&status); err != nil {
		t.Fatal(err)
	}
	if status != "deleted" {
		t.Fatalf("status after failed post-commit object cleanup = %q, want deleted tombstone", status)
	}
	if _, present := store.objects[failedKey]; !present {
		t.Fatalf("injected failure key was deleted anyway: deleted=%v", store.deleted)
	}
	var unfinished int
	if err := tx.QueryRow(ctx, `select count(*) from transcription_cleanup_jobs where recording_id = $1 and object_kind = 'recording_delete' and state <> 'completed'`, fixture.recordingID.Bytes()).Scan(&unfinished); err != nil {
		t.Fatal(err)
	}
	if unfinished == 0 {
		t.Fatal("failed object cleanup left no durable cleanup jobs")
	}

	execCleanupFixture(t, tx, `update transcription_cleanup_jobs set state = 'dead_letter', attempt_count = attempt_limit, lease_token_hash = null, lease_owner = null, lease_expires_at = null, updated_at = now() - interval '2 hours' where recording_id = $1 and object_kind = 'recording_delete' and state <> 'completed'`, fixture.recordingID.Bytes())
	now := time.Now().UTC()
	tokenHash := sha256.Sum256([]byte("sweeper-lease"))
	claimed, err := sqlc.New(tx).ClaimTranscriptionCleanupJob(ctx, sqlc.ClaimTranscriptionCleanupJobParams{LeaseTokenHash: tokenHash[:], LeaseOwner: pgtype.Text{String: "recording-source-cleanup", Valid: true}, LeaseExpiresAt: pgtype.Timestamptz{Time: now.Add(time.Minute), Valid: true}, Now: pgtype.Timestamptz{Time: now, Valid: true}})
	if err != nil {
		t.Fatalf("sweeper claim dead-lettered recording cleanup after rearm delay: %v", err)
	}
	if claimed.ObjectKind != "recording_delete" || claimed.State != "leased" {
		t.Fatalf("claimed cleanup = %s/%s, want leased recording_delete", claimed.ObjectKind, claimed.State)
	}
	execCleanupFixture(t, tx, `update transcription_cleanup_jobs set lease_expires_at = now() - interval '1 minute' where id = $1`, claimed.ID.Bytes)
	store.failures = nil
	execCleanupFixture(t, tx, `update transcription_cleanup_jobs set due_at = now() - interval '1 minute' where recording_id = $1 and object_kind = 'recording_delete' and state <> 'completed'`, fixture.recordingID.Bytes())
	if _, err := runRecordingDeleteCleanup(t, tx, objects); err != nil {
		t.Fatalf("retry cleanup after partial object deletion: %v", err)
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

func TestTranscriptDeleteReplayDoesNotAccelerateRecordingDeleteCleanup(t *testing.T) {
	ctx := t.Context()
	tx, fixture := newAllocationCleanupFixture(t, false, "render")
	defer tx.Rollback(ctx)
	var tenant pgtype.UUID
	if err := tx.QueryRow(ctx, `select tenant_id from recordings where id = $1`, fixture.recordingID.Bytes()).Scan(&tenant); err != nil {
		t.Fatal(err)
	}
	transcriptID, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	artifactKey := "tenants/" + utilities.IDFromBytes(tenant.Bytes).String() + "/transcripts/" + transcriptID.String() + "/attempts/1/document.json"
	execCleanupFixture(t, tx, `insert into transcriptions (id, tenant_id, recording_id, space_id, episode_id, status, languages, artifact_key, completed_at, deleted_at)
		select $1, tenant_id, id, space_id, episode_id, 'deleted', array['en'], $2, now() - interval '2 hours', now() - interval '1 hour' from recordings where id = $3`, transcriptID.Bytes(), artifactKey, fixture.recordingID.Bytes())
	deferredDueAt := time.Now().UTC().Add(30 * time.Minute)
	execCleanupFixture(t, tx, `insert into transcription_cleanup_jobs (id, tenant_id, recording_id, transcript_id, object_key, object_kind, due_at)
		values (gen_random_uuid(), $1, $2, null, $3, 'recording_delete', $4)`, tenant.Bytes, fixture.recordingID.Bytes(), artifactKey, deferredDueAt)
	repository := postgres.NewTranscriptRepositoryWithPool(sqlc.New(tx), nestedTransactor{tx})

	if _, err := repository.Delete(ctx, utilities.IDFromBytes(tenant.Bytes), transcriptID); err != nil {
		t.Fatalf("replay transcript delete: %v", err)
	}
	var dueAt time.Time
	if err := tx.QueryRow(ctx, `select due_at from transcription_cleanup_jobs where recording_id = $1 and object_key = $2`, fixture.recordingID.Bytes(), artifactKey).Scan(&dueAt); err != nil {
		t.Fatal(err)
	}
	if dueAt.Before(deferredDueAt.Add(-time.Second)) {
		t.Fatalf("transcript delete replay accelerated recording cleanup to %v, want deferred due_at %v", dueAt, deferredDueAt)
	}
}
