package postgres_test

import (
	"context"
	"crypto/sha256"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/transcripts"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type failingTranscript struct {
	tx                 pgx.Tx
	tenant, transcript utilities.ID
	jobs               []utilities.ID
}

const failingTranscriptOwner, failingTranscriptToken = "transcription-dispatcher", "synthetic-lease-token"

// newFailingTranscript seeds a transcribing Transcript with two leased chunk jobs, in a transaction the test rolls back.
func newFailingTranscript(t *testing.T, leaseExpiresIn string) failingTranscript {
	t.Helper()
	if testing.Short() {
		t.Skip("postgres integration")
	}
	ctx := context.Background()
	databaseURL := os.Getenv(config.DatabaseURL)
	if databaseURL == "" {
		databaseURL = config.DefaultDatabaseURL
	}
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Skipf("postgres unavailable: %v", err)
	}
	t.Cleanup(pool.Close)
	if err := pool.Ping(ctx); err != nil {
		t.Skipf("postgres unavailable: %v", err)
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tx.Rollback(context.Background()) })
	id := func() utilities.ID { return newReleaseTestID(t) }
	f := failingTranscript{tx: tx, tenant: id(), transcript: id(), jobs: []utilities.ID{id(), id()}}
	space, episode, recording := id(), id(), id()
	hash := sha256.Sum256([]byte(failingTranscriptToken))
	for _, step := range []struct {
		query string
		args  []any
	}{
		{`insert into tenants(id,name) values($1,'transcript failure code')`, []any{f.tenant.Bytes()}},
		{`insert into spaces(id,name,tenant_id,slug,media_plane) values($1,'transcript failure code',$2,$3,$4)`, []any{space.Bytes(), f.tenant.Bytes(), "failure-code-" + space.String(), mediaplane.ProviderChalkSFU.SettingName()}},
		{`insert into episodes(id,status,space_id,tenant_id,config_snapshot) values($1,'ended',$2,$3,'{}')`, []any{episode.Bytes(), space.Bytes(), f.tenant.Bytes()}},
		{`insert into recordings(id,tenant_id,space_id,episode_id,status,storage_provider,metadata) values($1,$2,$3,$4,'completed','s3','{}')`, []any{recording.Bytes(), f.tenant.Bytes(), space.Bytes(), episode.Bytes()}},
		{`insert into transcriptions(id,tenant_id,recording_id,space_id,episode_id,status,languages) values($1,$2,$3,$4,$5,'transcribing','{en}')`, []any{f.transcript.Bytes(), f.tenant.Bytes(), recording.Bytes(), space.Bytes(), episode.Bytes()}},
	} {
		if _, err := tx.Exec(ctx, step.query, step.args...); err != nil {
			t.Fatal(err)
		}
	}
	for i, job := range f.jobs {
		if _, err := tx.Exec(ctx, `insert into artifact_jobs (id, idempotency_key, tenant_id, recording_id, transcript_id, artifact_kind, payload_schema_version,
				state, attempt_count, lease_token_hash, lease_owner, lease_expires_at)
			values ($1, $2, $3, $4, $5, 'transcription_chunk', 1, 'leased', 4, $6, $7, now() + $8::interval)`,
			job.Bytes(), "failure-code-"+job.String(), f.tenant.Bytes(), recording.Bytes(), f.transcript.Bytes(), hash[:], failingTranscriptOwner, leaseExpiresIn); err != nil {
			t.Fatalf("job %d: %v", i, err)
		}
	}
	return f
}

func (f failingTranscript) read(t *testing.T) transcripts.Transcript {
	t.Helper()
	transcript, err := postgres.NewTranscriptRepository(sqlc.New(f.tx)).Get(t.Context(), f.tenant, f.transcript)
	if err != nil {
		t.Fatal(err)
	}
	return transcript
}

// A failed Transcript said only terminal_failure; the reason lived on a dead-lettered job no public route shows.
// The worker's terminal report now puts its code on the Transcript, and the sibling it cancels does not replace it.
func TestATranscriptThatFailsSaysWhy(t *testing.T) {
	f := newFailingTranscript(t, "15 minutes")
	if got := f.read(t); got.FailureCode != nil {
		t.Fatalf("a transcribing Transcript has failure_code %q", *got.FailureCode)
	}
	now := time.Now()
	if _, err := sqlc.New(f.tx).RetryArtifactJob(t.Context(), sqlc.RetryArtifactJobParams{
		Terminal: true, AvailableAt: pgtype.Timestamptz{Time: now, Valid: true}, ErrorCode: pgtype.Text{String: "provider_schema_invalid", Valid: true},
		ErrorDetail: pgtype.Text{String: "dispatcher retry", Valid: true}, ID: pgtype.UUID{Bytes: f.jobs[0].Bytes(), Valid: true}, Attempt: 4,
		LeaseOwner: pgtype.Text{String: failingTranscriptOwner, Valid: true}, LeaseTokenHash: leaseTokenHash(), Now: pgtype.Timestamptz{Time: now, Valid: true},
	}); err != nil {
		t.Fatal(err)
	}
	got := f.read(t)
	if got.Status != transcripts.StatusTerminalFailure || got.FailureCode == nil || *got.FailureCode != "provider_schema_invalid" {
		t.Fatalf("Transcript = %s with failure_code %v, want terminal_failure with provider_schema_invalid", got.Status, got.FailureCode)
	}
	var sibling string
	if err := f.tx.QueryRow(t.Context(), `select error_code from artifact_jobs where id = $1`, f.jobs[1].Bytes()).Scan(&sibling); err != nil || sibling != "transcript_terminal_failure" {
		t.Fatalf("sibling job code = %q, %v; the test no longer covers the cancelled sibling", sibling, err)
	}

	// A Transcript that leaves terminal_failure is no longer failed, so it carries no code.
	if _, err := f.tx.Exec(t.Context(), `update transcriptions set status = 'preparing' where id = $1`, f.transcript.Bytes()); err != nil {
		t.Fatal(err)
	}
	if got := f.read(t); got.FailureCode != nil {
		t.Fatalf("a reopened Transcript keeps failure_code %q", *got.FailureCode)
	}
}

// Lease recovery at the attempt limit fails the Transcript without a worker report; the code says so.
func TestATranscriptWhoseWorkerVanishedSaysTheLeaseExpired(t *testing.T) {
	f := newFailingTranscript(t, "-1 minute")
	now := time.Now()
	if _, err := sqlc.New(f.tx).RecoverExpiredArtifactJobs(t.Context(), sqlc.RecoverExpiredArtifactJobsParams{
		AvailableAt: pgtype.Timestamptz{Time: now, Valid: true}, Now: pgtype.Timestamptz{Time: now, Valid: true},
	}); err != nil {
		t.Fatal(err)
	}
	if got := f.read(t); got.Status != transcripts.StatusTerminalFailure || got.FailureCode == nil || *got.FailureCode != "lease_expired" {
		t.Fatalf("Transcript = %s with failure_code %v, want terminal_failure with lease_expired", got.Status, got.FailureCode)
	}
}

// A claim that finds a lease expired at the attempt limit dead-letters it and fails the Transcript in the same
// statement, before it leases anything else.
func TestATranscriptFailedWhileClaimingSaysTheLeaseExpired(t *testing.T) {
	f := newFailingTranscript(t, "-1 minute")
	now := time.Now()
	_, err := sqlc.New(f.tx).ClaimArtifactJob(t.Context(), sqlc.ClaimArtifactJobParams{
		LeaseTokenHash: leaseTokenHash(), LeaseOwner: pgtype.Text{String: "another-dispatcher", Valid: true},
		LeaseExpiresAt: pgtype.Timestamptz{Time: now.Add(15 * time.Minute), Valid: true}, Now: pgtype.Timestamptz{Time: now, Valid: true},
	})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		t.Fatal(err)
	}
	if got := f.read(t); got.Status != transcripts.StatusTerminalFailure || got.FailureCode == nil || *got.FailureCode != "lease_expired" {
		t.Fatalf("Transcript = %s with failure_code %v, want terminal_failure with lease_expired", got.Status, got.FailureCode)
	}
}

// An expired transcription source cancels the chunk jobs and fails the Transcript in one statement, the shape
// of MarkDueRecordingTranscriptionSourcesForCleanup. No job is dead-lettered, so the cancelled job's code is the reason.
func TestATranscriptWhoseSourceExpiredSaysSo(t *testing.T) {
	f := newFailingTranscript(t, "15 minutes")
	if _, err := f.tx.Exec(t.Context(), `with cancelled_jobs as (
			update artifact_jobs jobs
			set state = 'cancelled', error_code = 'transcription_source_expired',
				error_detail = 'transcription source lease reached its hard deadline',
				lease_token_hash = null, lease_owner = null, lease_expires_at = null,
				terminal_at = now(), updated_at = now()
			where jobs.transcript_id = $1 and jobs.state in ('pending', 'retryable', 'leased')
			returning jobs.transcript_id
		)
		update transcriptions transcript
		set status = 'terminal_failure', updated_at = now()
		where transcript.id in (select transcript_id from cancelled_jobs)
		  and transcript.status not in ('complete', 'terminal_failure', 'deleted')`, f.transcript.Bytes()); err != nil {
		t.Fatal(err)
	}
	if got := f.read(t); got.Status != transcripts.StatusTerminalFailure || got.FailureCode == nil || *got.FailureCode != "transcription_source_expired" {
		t.Fatalf("Transcript = %s with failure_code %v, want terminal_failure with transcription_source_expired", got.Status, got.FailureCode)
	}
}

func leaseTokenHash() []byte {
	hash := sha256.Sum256([]byte(failingTranscriptToken))
	return hash[:]
}
