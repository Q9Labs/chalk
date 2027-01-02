package postgres_test

import (
	"crypto/sha256"
	"errors"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/transcripts"
)

func wantWait(t *testing.T, from, until time.Time, want time.Duration) {
	t.Helper()
	if wait := until.Sub(from).Round(time.Millisecond); wait != want {
		t.Fatalf("the next attempt is in %s, want %s", wait, want)
	}
}

func TestAFailedTranscriptJobWaitsLongerEachTimeThenFailsTheTranscript(t *testing.T) {
	f := newFailingTranscript(t, "15 minutes")
	repository := postgres.NewTranscriptRepositoryWithPool(sqlc.New(f.tx), nestedTransactor{f.tx})
	now := time.Now()
	retry := func(attempt int, askedFor time.Time) transcripts.Job {
		t.Helper()
		if _, err := f.tx.Exec(t.Context(), `update artifact_jobs set state = 'leased', attempt_count = $2, lease_token_hash = $3, lease_owner = $4, lease_expires_at = now() + interval '15 minutes' where id = $1`,
			f.jobs[0].Bytes(), attempt, leaseTokenHash(), failingTranscriptOwner); err != nil {
			t.Fatal(err)
		}
		job, err := repository.Retry(t.Context(), transcripts.RetryInput{
			LeaseInput:  transcripts.LeaseInput{JobID: f.jobs[0], Attempt: attempt, LeaseOwner: failingTranscriptOwner, LeaseToken: failingTranscriptToken, Now: now},
			AvailableAt: askedFor, ErrorCode: "provider_unavailable", ErrorDetail: "dispatcher retry",
		})
		if err != nil {
			t.Fatalf("retry attempt %d: %v", attempt, err)
		}
		return job
	}
	for attempt, wait := range []time.Duration{30 * time.Second, time.Minute, 2 * time.Minute} {
		job := retry(attempt+1, time.Time{})
		if job.State != "retryable" || job.TerminalAt != nil || job.LeaseExpiresAt != nil {
			t.Fatalf("job after attempt %d = %s (terminal %v, lease %v), want a free retryable job", attempt+1, job.State, job.TerminalAt, job.LeaseExpiresAt)
		}
		wantWait(t, now, job.AvailableAt, wait)
	}
	wantWait(t, now, retry(1, now.Add(7*time.Minute)).AvailableAt, 7*time.Minute)

	if job := retry(4, time.Time{}); job.State != "dead_letter" || job.TerminalAt == nil {
		t.Fatalf("job at its limit = %s (terminal %v), want dead_letter", job.State, job.TerminalAt)
	}
	if got := f.read(t); got.Status != transcripts.StatusTerminalFailure {
		t.Fatalf("Transcript = %s, want terminal_failure", got.Status)
	}
}

func TestAFailedCleanupJobWaitsLongerEachTimeThenStops(t *testing.T) {
	tx, fixture := newAllocationCleanupFixture(t, false, "render")
	defer tx.Rollback(t.Context())
	repository := postgres.NewTranscriptRepository(sqlc.New(tx))
	id := newReleaseTestID(t)
	const owner, token = "transcription-cleanup", "cleanup-retry-token"
	hash := sha256.Sum256([]byte(token))
	if _, err := tx.Exec(t.Context(), `insert into transcription_cleanup_jobs (id, tenant_id, recording_id, object_key, object_kind, due_at)
		select $1, tenant_id, id, 'synthetic/cleanup-retry', 'recording_source', now() from recordings where id = $2`, id.Bytes(), fixture.recordingID.Bytes()); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	retry := func(attempt int, leaseExpiresIn string, terminal bool) (transcripts.CleanupJob, error) {
		t.Helper()
		if _, err := tx.Exec(t.Context(), `update transcription_cleanup_jobs set state = 'leased', attempt_count = $2, lease_token_hash = $3, lease_owner = $4, lease_expires_at = $5::timestamptz + $6::interval where id = $1`,
			id.Bytes(), attempt, hash[:], owner, now, leaseExpiresIn); err != nil {
			t.Fatal(err)
		}
		return repository.RetryCleanup(t.Context(), transcripts.CleanupRetryInput{
			CleanupLeaseInput: transcripts.CleanupLeaseInput{JobID: id, Attempt: attempt, LeaseOwner: owner, LeaseToken: token, Now: now},
			ErrorCode:         "object_delete_failed", ErrorDetail: "cleanup retry", Terminal: terminal,
		})
	}
	for attempt, wait := range map[int]time.Duration{1: 5 * time.Minute, 2: 10 * time.Minute, 3: 20 * time.Minute, 7: 30 * time.Minute} {
		job, err := retry(attempt, "2 minutes", false)
		if err != nil || job.State != "retryable" {
			t.Fatalf("job after attempt %d = %s, %v; want retryable", attempt, job.State, err)
		}
		wantWait(t, now, job.DueAt, wait)
	}
	if job, err := retry(8, "2 minutes", false); err != nil || job.State != "dead_letter" {
		t.Fatalf("job at its limit = %s, %v; want dead_letter", job.State, err)
	}
	if job, err := retry(1, "2 minutes", true); err != nil || job.State != "dead_letter" {
		t.Fatalf("job the worker gave up on = %s, %v; want dead_letter", job.State, err)
	}
	if _, err := retry(1, "-1 second", false); !errors.Is(err, transcripts.ErrStaleLease) {
		t.Fatalf("retry with an expired lease = %v, want a stale lease", err)
	}
}
