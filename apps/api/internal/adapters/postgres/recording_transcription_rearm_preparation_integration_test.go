package postgres_test

import (
	"bytes"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// failTranscriptionPreparation leaves the job as production does after every
// preparation attempt failed: claimed, out of attempts, with its authority kept.
func failTranscriptionPreparation(t *testing.T, f transcriptionRearmFixture, attempts, generation int, errorCode string) {
	t.Helper()
	execCleanupFixture(t, f.tx, `update recording_jobs set state = 'terminal_failure', attempt_count = $2, fencing_generation = $3,
		error_code = $4, error_detail = 'fixture preparation failure', lease_token = null, lease_owner = null,
		lease_expires_at = null, terminal_at = now() where id = $1`, f.transcriptionJobID.Bytes(), attempts, generation, errorCode)
	execCleanupFixture(t, f.tx, `insert into recording_job_attempt_authorities (
		job_id, attempt_count, fencing_generation, capture_epoch, claim_request_id, kind, lease_owner, lease_token,
		lease_expires_at, envelope_bytes, envelope_digest
	) values ($1, $2, $3, 1, gen_random_uuid(), 'transcription', 'failed-worker', 'failed-lease', now(), '{}'::bytea, $4)`,
		f.transcriptionJobID.Bytes(), attempts, generation, bytes.Repeat([]byte{9}, 32))
	// The sweep has already deleted what the failed attempt prepared. The capture is untouched.
	execCleanupFixture(t, f.tx, `insert into transcription_cleanup_jobs (
		id, tenant_id, recording_id, object_key, object_kind, due_at, state, verified_at
	) values (gen_random_uuid(), $1, $2, $3::text || gen_random_uuid()::text || '.ogg', 'recording_source', now(), 'completed', now())`,
		f.tenantID.Bytes(), f.recordingID.Bytes(), "fixtures/"+f.recordingID.String()+"/render/1/transcription_audio/")
}

func TestTranscriptionRearmGivesFailedPreparationFreshAttempts(t *testing.T) {
	f := newTranscriptionRearmFixture(t, false)
	for round, failedGeneration := range []int{3, 7} {
		failTranscriptionPreparation(t, f, 3, failedGeneration, "render_source_preparation_failed")
		result, err := f.repository.RearmTranscription(t.Context(), rearmInput(f.recordingID))
		if err != nil {
			t.Fatalf("round %d: rearm failed preparation: %v", round, err)
		}
		if result.FencingGeneration != int64(failedGeneration+1) {
			t.Fatalf("round %d: generation=%d", round, result.FencingGeneration)
		}
		claimed, err := sqlc.New(f.tx).ClaimRecordingJob(t.Context(), sqlc.ClaimRecordingJobParams{
			LeaseOwner: "rearm-test-worker", Kind: "transcription", TranscriptionEnabled: true, MaximumRenderSeconds: 86400,
			LeaseToken:     pgtype.Text{String: "rearm-test-lease", Valid: true},
			LeaseExpiresAt: pgtype.Timestamptz{Time: time.Now().Add(time.Hour), Valid: true},
		})
		if err != nil {
			t.Fatalf("round %d: claim rearmed preparation: %v", round, err)
		}
		if utilities.IDFromBytes(claimed.ID.Bytes) != f.transcriptionJobID || claimed.AttemptCount != 1 || claimed.FencingGeneration != int64(failedGeneration+2) {
			t.Fatalf("round %d: claim id=%s attempt=%d generation=%d", round, claimed.ID.String(), claimed.AttemptCount, claimed.FencingGeneration)
		}
	}
	var archivedAttempts, archived int
	if err := f.tx.QueryRow(t.Context(), `select min(attempt_count), count(*) from recording_job_failure_history where job_id = $1 and error_code = 'render_source_preparation_failed'`, f.transcriptionJobID.Bytes()).Scan(&archivedAttempts, &archived); err != nil || archived != 2 || archivedAttempts != 3 {
		t.Fatalf("archived failures=%d attempts=%d err=%v", archived, archivedAttempts, err)
	}
}

func TestTranscriptionRearmRefusesOtherTerminalFailures(t *testing.T) {
	f := newTranscriptionRearmFixture(t, false)
	failTranscriptionPreparation(t, f, 3, 3, "transcription_disabled")
	if _, err := f.repository.RearmTranscription(t.Context(), rearmInput(f.recordingID)); !errors.Is(err, recordingpipeline.ErrTranscriptionRearmUnavailable) {
		t.Fatalf("other failure rearm error: %v", err)
	}
}
