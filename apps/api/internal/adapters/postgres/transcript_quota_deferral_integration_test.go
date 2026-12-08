package postgres_test

import (
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/transcripts"
)

// On 2026-12-07 OpenRouter refused two classes' chunks with 402 in_flight_budget_exhausted. Each chunk spent its
// four attempts in about two minutes, the last one dead-lettered, and that cancelled every unfinished sibling and
// failed 76-minute Transcripts. A quota refusal now gives the attempt back and waits, so nothing dies of it.
func TestAProviderQuotaRefusalWaitsInsteadOfFailingTheTranscript(t *testing.T) {
	f := newFailingTranscript(t, "15 minutes")
	if _, err := f.tx.Exec(t.Context(), `update artifact_jobs set created_at = now() - interval '20 minutes' where id = $1`, f.jobs[0].Bytes()); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	if _, err := sqlc.New(f.tx).RetryArtifactJob(t.Context(), sqlc.RetryArtifactJobParams{
		Deferred: true, AvailableAt: pgtype.Timestamptz{Time: now.Add(20 * time.Second), Valid: true}, ErrorCode: pgtype.Text{String: "provider_payment_required", Valid: true},
		ErrorDetail: pgtype.Text{String: "dispatcher retry", Valid: true}, ID: pgtype.UUID{Bytes: f.jobs[0].Bytes(), Valid: true}, Attempt: 4,
		LeaseOwner: pgtype.Text{String: failingTranscriptOwner, Valid: true}, LeaseTokenHash: leaseTokenHash(), Now: pgtype.Timestamptz{Time: now, Valid: true},
	}); err != nil {
		t.Fatal(err)
	}
	// The statement returns the row as it was before its own update, so read the job back as callers do.
	job, err := sqlc.New(f.tx).GetArtifactJob(t.Context(), pgtype.UUID{Bytes: f.jobs[0].Bytes(), Valid: true})
	if err != nil {
		t.Fatal(err)
	}
	if job.State != "retryable" || job.AttemptCount != 3 || job.TerminalAt.Valid {
		t.Fatalf("deferred job = %s at attempt %d (terminal %v), want retryable at attempt 3", job.State, job.AttemptCount, job.TerminalAt.Valid)
	}
	if wait := job.AvailableAt.Time.Sub(now); wait < 4*time.Minute || wait > 6*time.Minute {
		t.Fatalf("a job 20 minutes old waits %s, want about a quarter of its age", wait)
	}
	if job.ErrorCode.String != "provider_payment_required" {
		t.Fatalf("deferred job error_code = %q, want the refusal kept visible", job.ErrorCode.String)
	}
	if got := f.read(t); got.Status == transcripts.StatusTerminalFailure {
		t.Fatalf("a quota refusal failed the Transcript")
	}
	var sibling string
	if err := f.tx.QueryRow(t.Context(), `select state from artifact_jobs where id = $1`, f.jobs[1].Bytes()).Scan(&sibling); err != nil || sibling != "leased" {
		t.Fatalf("sibling job = %q, %v; a quota refusal must not cancel it", sibling, err)
	}
}
