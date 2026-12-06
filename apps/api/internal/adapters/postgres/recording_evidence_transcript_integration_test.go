package postgres_test

import (
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// transcriptionJob adds the succeeded transcription job that prepared a failing Transcript's source.
func transcriptionJob(t *testing.T, f failingTranscript) evidenceRun {
	var recording, episode [16]byte
	if err := f.tx.QueryRow(t.Context(), `select recording_id, episode_id from transcriptions where id = $1`, f.transcript.Bytes()).Scan(&recording, &episode); err != nil {
		t.Fatal(err)
	}
	job, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	execCleanupFixture(t, f.tx, `insert into recording_jobs (id, tenant_id, episode_id, recording_id, kind, idempotency_key, payload_schema_version,
		state, available_at, attempt_count, attempt_limit, fencing_generation, terminal_at)
		values ($1, $2, $3, $4, 'transcription', $5, 1, 'succeeded', now(), 1, 3, 1, now())`,
		job.Bytes(), f.tenant.Bytes(), episode, recording, "evidence-transcription-"+job.String())
	return evidenceRun{tx: f.tx, recording: utilities.IDFromBytes(recording), job: job}
}

func failedTranscript(t *testing.T, code, description string) evidenceRun {
	f := newFailingTranscript(t, "15 minutes")
	rollBackOnCleanup(t, f.tx)
	run := transcriptionJob(t, f)
	now := time.Now()
	if _, err := sqlc.New(f.tx).RetryArtifactJob(t.Context(), sqlc.RetryArtifactJobParams{
		Terminal: true, AvailableAt: pgtype.Timestamptz{Time: now, Valid: true}, ErrorCode: pgtype.Text{String: code, Valid: true},
		ErrorDetail: pgtype.Text{String: "dispatcher retry", Valid: true}, ID: pgtype.UUID{Bytes: f.jobs[0].Bytes(), Valid: true}, Attempt: 4,
		LeaseOwner: pgtype.Text{String: failingTranscriptOwner, Valid: true}, LeaseTokenHash: leaseTokenHash(), Now: pgtype.Timestamptz{Time: now, Valid: true},
	}); err != nil {
		t.Fatal(err)
	}
	run.description = description
	return run
}

func completedTranscript(t *testing.T) evidenceRun {
	f := newFailingTranscript(t, "15 minutes")
	rollBackOnCleanup(t, f.tx)
	run := transcriptionJob(t, f)
	execCleanupFixture(t, f.tx, `update transcriptions set status = 'complete', completed_at = now() where id = $1`, f.transcript.Bytes())
	run.description = "The transcription job prepared the source and the Transcript completed."
	return run
}

// sourceExpired lets a transcription job's source window close with the job in the given state, then runs lease recovery.
func sourceExpired(t *testing.T, state, description string) evidenceRun {
	tx, f := newAllocationCleanupFixtureWithMode(t, false, "capture", "automatic", true)
	rollBackOnCleanup(t, tx)
	execCleanupFixture(t, tx, `update recording_jobs set state = 'succeeded', lease_token = null, lease_owner = null, lease_expires_at = null, terminal_at = now() where id = $1`, f.jobID.Bytes())
	execCleanupFixture(t, tx, `update recording_pipelines set capture_completed_at = now() - interval '2 hours', capture_ready_at = now() - interval '2 hours' where recording_id = $1`, f.recordingID.Bytes())
	job, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	execCleanupFixture(t, tx, `insert into recording_jobs (id, tenant_id, episode_id, recording_id, kind, idempotency_key, payload_schema_version,
		state, attempt_count, fencing_generation, lease_token, lease_owner, lease_expires_at, available_at, attempt_limit, created_at)
		select $1, tenant_id, episode_id, recording_id, 'transcription', $2, 1, `+state+`, now() - interval '2 hours', 3, now() - interval '2 hours'
		from recording_jobs where id = $3`, job.Bytes(), "evidence-transcription-"+job.String(), f.jobID.Bytes())
	if _, err := transactionalPipelineRepository(tx).RecoverExpired(t.Context()); err != nil {
		t.Fatal(err)
	}
	return evidenceRun{tx: tx, recording: f.recordingID, job: job, description: description}
}
