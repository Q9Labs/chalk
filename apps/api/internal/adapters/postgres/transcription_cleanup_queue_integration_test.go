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
	"github.com/q9labs/chalk/apps/api/internal/transcripts"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// A waiting transcription source gets its cleanup jobs once. Before this, every
// cleanup claim re-upserted the manifest and every chunk of up to 100 waiting
// sources, which ran millions of no-op writes a week while the queue drained.
func TestCleanupClaimQueuesWaitingSourceOnce(t *testing.T) {
	ctx := t.Context()
	tx, fixture := newAllocationCleanupFixture(t, false, "render")
	execCleanupFixture(t, tx, `update recording_transcription_sources set status = 'cleanup_pending', cleanup_due_at = now() - interval '1 minute' where recording_id = $1`, fixture.recordingID.Bytes())
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("commit cleanup queue fixture: %v", err)
	}
	databaseURL := os.Getenv(config.DatabaseURL)
	if databaseURL == "" {
		databaseURL = config.DefaultDatabaseURL
	}
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatalf("open cleanup queue database: %v", err)
	}
	defer pool.Close()
	repository := postgres.NewTranscriptRepositoryWithPool(sqlc.New(pool), pool)
	claim := func() {
		t.Helper()
		_, _, err := repository.ClaimCleanup(ctx, transcripts.CleanupClaimInput{Owner: "cleanup-queue-test", LeaseDuration: time.Minute, Now: time.Now().UTC()})
		if err != nil && !errors.Is(err, transcripts.ErrNoClaimableJob) {
			t.Fatalf("claim cleanup: %v", err)
		}
	}
	pendingSourceJobs := func() map[string]time.Time {
		t.Helper()
		rows, err := pool.Query(ctx, `select id::text, updated_at from transcription_cleanup_jobs where recording_id = $1 and object_kind in ('source_manifest', 'source_chunk') and state = 'pending'`, fixture.recordingID.Bytes())
		if err != nil {
			t.Fatalf("list source cleanup jobs: %v", err)
		}
		defer rows.Close()
		jobs := map[string]time.Time{}
		for rows.Next() {
			var id string
			var updatedAt time.Time
			if err := rows.Scan(&id, &updatedAt); err != nil {
				t.Fatalf("scan source cleanup job: %v", err)
			}
			jobs[id] = updatedAt
		}
		return jobs
	}

	claim()
	var status string
	if err := pool.QueryRow(ctx, `select status from recording_transcription_sources where recording_id = $1`, fixture.recordingID.Bytes()).Scan(&status); err != nil {
		t.Fatalf("read source status: %v", err)
	}
	if status != "deleting" {
		t.Fatalf("source status after its cleanup jobs were queued = %q, want deleting", status)
	}
	var queued int
	if err := pool.QueryRow(ctx, `select count(*) from transcription_cleanup_jobs where recording_id = $1 and object_kind = 'source_manifest'`, fixture.recordingID.Bytes()).Scan(&queued); err != nil {
		t.Fatalf("count manifest cleanup jobs: %v", err)
	}
	if queued != 1 {
		t.Fatalf("manifest cleanup jobs = %d, want 1", queued)
	}
	before := pendingSourceJobs()
	claim()
	for id, updatedAt := range pendingSourceJobs() {
		if previous, ok := before[id]; ok && !previous.Equal(updatedAt) {
			t.Fatalf("cleanup claim rewrote unchanged source cleanup job %s (%s -> %s)", id, previous, updatedAt)
		}
	}
}

// The rescue of two failed transcripts on 2026-12-08 worked only because cleanup was too slow to have deleted the failed
// Transcripts' audio. A failed Transcript's source now waits for its own expiry, so a redrive stays possible.
func TestAFailedTranscriptKeepsItsSourceAudioUntilTheSourceExpires(t *testing.T) {
	ctx := t.Context()
	tx, fixture := newAllocationCleanupFixture(t, false, "render")
	defer func() { _ = tx.Rollback(ctx) }()
	transcriptID, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	execCleanupFixture(t, tx, `insert into transcriptions (id, tenant_id, recording_id, space_id, episode_id, status, languages)
		select $1, tenant_id, id, space_id, episode_id, 'terminal_failure', '{en}' from recordings where id = $2`, transcriptID.Bytes(), fixture.recordingID.Bytes())
	execCleanupFixture(t, tx, `update recording_transcription_sources set committed_at = now() - interval '1 hour', expires_at = now() + interval '3 hours',
		status = 'leased', lease_transcript_id = $2, lease_expires_at = now() + interval '5 hours', cleanup_due_at = null where recording_id = $1`, fixture.recordingID.Bytes(), transcriptID.Bytes())
	now := time.Now()
	if _, err := sqlc.New(tx).MarkDueRecordingTranscriptionSourcesForCleanup(ctx, pgtype.Timestamptz{Time: now, Valid: true}); err != nil {
		t.Fatal(err)
	}
	var status string
	var dueAt, expiresAt time.Time
	if err := tx.QueryRow(ctx, `select status, cleanup_due_at, expires_at from recording_transcription_sources where recording_id = $1`, fixture.recordingID.Bytes()).Scan(&status, &dueAt, &expiresAt); err != nil {
		t.Fatal(err)
	}
	if status != "cleanup_pending" || !dueAt.Equal(expiresAt) {
		t.Fatalf("failed Transcript's source = %s due %s, want cleanup_pending due at its expiry %s", status, dueAt, expiresAt)
	}
}
