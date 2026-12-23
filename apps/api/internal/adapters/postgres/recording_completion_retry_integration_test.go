package postgres_test

import (
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
)

func failStoppedCompletion(t *testing.T, tx pgx.Tx, lease recordingpipeline.LeaseInput, code string) recordingpipeline.JobState {
	t.Helper()
	// Claims compare with the transaction's fixed now(), so the next one is due at once.
	var due time.Time
	if err := tx.QueryRow(t.Context(), `select now()`).Scan(&due); err != nil {
		t.Fatal(err)
	}
	failed, err := postgres.NewRecordingPipelineRepositoryWithQueriesAndTransactor(sqlc.New(tx), nestedTransactor{tx}, nil).Fail(t.Context(), recordingpipeline.FailureInput{
		LeaseInput: lease, AvailableAt: due, ErrorCode: code, ErrorDetail: "stage=api_complete outcome=returned error_class=http http_status=500",
	})
	if err != nil {
		t.Fatalf("report %s for attempt %d: %v", code, lease.AttemptCount, err)
	}
	return failed.State
}

func completionReservationState(t *testing.T, tx pgx.Tx, f transcriptionAllocationCleanupFixture) (state string) {
	t.Helper()
	if err := tx.QueryRow(t.Context(), `select reservations.state from recording_reservations reservations
		join recording_pipelines pipelines on pipelines.reservation_id = reservations.id where pipelines.recording_id = $1`, f.recordingID.Bytes()).Scan(&state); err != nil {
		t.Fatal(err)
	}
	return state
}

// Production, 2026-12-23: completion got a 500 from the API 438 times in eleven minutes, and the recording ended as
// failed although every piece of it was stored.
func TestACompletionTheAPICannotServeIsRetriedForADay(t *testing.T) {
	tx, f, lease := newStoppedCompletionFixture(t)
	defer tx.Rollback(t.Context())
	execCleanupFixture(t, tx, `update recording_reservations set state = 'reserved' where recording_id = $1`, f.recordingID.Bytes())
	for range 6 {
		if state := failStoppedCompletion(t, tx, lease, "capture_completion_unavailable"); state != recordingpipeline.JobStatePending {
			t.Fatalf("attempt %d: state = %s, want another retry", lease.AttemptCount, state)
		}
		if state := completionReservationState(t, tx, f); state != "released" {
			t.Fatalf("attempt %d: a waiting completion keeps its place among the running recordings: %s", lease.AttemptCount, state)
		}
		lease = claimStoppedCompletion(t, tx, f)
	}
	// This fixture keeps pieces for one day. A confirmed stop needs no such deadline, so only the retry day can end it.
	execCleanupFixture(t, tx, `insert into sync_external_operations(tenant_id,space_id,episode_id,external_operation_id,request_key,request_fingerprint,operation_name,recording_id,payload,status,completed_at)
		select tenant_id,space_id,episode_id,gen_random_uuid(),'stopped-'||id::text,$2,'recording_capture_stopped',id,jsonb_build_object('stopOperationId',$3::uuid::text,'captureEpoch',1),'applied',now() from recordings where id=$1`, f.recordingID.Bytes(), f.digest, f.jobID.Bytes())
	execCleanupFixture(t, tx, `update sync_recordings set status = 'stopped', completed_at = now() where recording_id = $1`, f.recordingID.Bytes())
	execCleanupFixture(t, tx, `update recording_pipelines set stop_requested_at = now() - interval '25 hours' where recording_id = $1`, f.recordingID.Bytes())
	for retry := 1; ; retry++ {
		state := failStoppedCompletion(t, tx, lease, "capture_completion_unavailable")
		if state == recordingpipeline.JobStateTerminalFailure {
			if retry != 3 {
				t.Fatalf("the recording failed on retry %d after the day, want the third", retry)
			}
			return
		}
		if retry > 3 {
			t.Fatalf("retry %d after the day: state = %s, want a failed recording", retry, state)
		}
		lease = claimStoppedCompletion(t, tx, f)
	}
}

func TestACompletionThatIsRejectedStillFailsOnTheThirdRetry(t *testing.T) {
	tx, f, lease := newStoppedCompletionFixture(t)
	defer tx.Rollback(t.Context())
	for retry := 1; retry < 3; retry++ {
		if state := failStoppedCompletion(t, tx, lease, "capture_completion_failed"); state != recordingpipeline.JobStatePending {
			t.Fatalf("retry %d: state = %s, want another", retry, state)
		}
		lease = claimStoppedCompletion(t, tx, f)
	}
	if state := failStoppedCompletion(t, tx, lease, "capture_completion_failed"); state != recordingpipeline.JobStateTerminalFailure {
		t.Fatalf("state = %s, want a failed recording", state)
	}
}

func TestACompletionThatLostItsWorkerWaitsWithoutSpendingARetry(t *testing.T) {
	tx, f, _ := newStoppedCompletionFixture(t)
	defer tx.Rollback(t.Context())
	queries := sqlc.New(tx)
	execCleanupFixture(t, tx, `update recording_reservations set state = 'reserved' where recording_id = $1`, f.recordingID.Bytes())
	loseWorker := func() {
		execCleanupFixture(t, tx, `update recording_jobs set lease_expires_at = now() - interval '1 second' where id = $1`, f.jobID.Bytes())
		for range 3 { // maintenance visits a waiting completion again and again
			if _, err := queries.RecoverExpiredRecordingJobs(t.Context(), 7200); err != nil {
				t.Fatal(err)
			}
		}
	}
	loseWorker()
	claimStoppedCompletion(t, tx, f) // the first loss is retried at once
	loseWorker()
	var state string
	var wait float64
	var counted int
	if err := tx.QueryRow(t.Context(), `select state, extract(epoch from available_at - now())::float8, recording_capture_completion_attempts(id)
		from recording_jobs where id = $1`, f.jobID.Bytes()).Scan(&state, &wait, &counted); err != nil {
		t.Fatal(err)
	}
	if state != "pending" || wait != time.Minute.Seconds() || counted != 0 {
		t.Fatalf("state=%s wait=%.0fs counted=%d; want pending for a minute with no retry spent", state, wait, counted)
	}
	if state := completionReservationState(t, tx, f); state != "released" {
		t.Fatalf("a waiting completion keeps its place among the running recordings: %s", state)
	}
}

// The retry gave the recording's place back, which must not cost it the work that follows a finished capture.
func TestACompletionThatSucceedsAfterARetryQueuesWhatFollows(t *testing.T) {
	tx, f, lease := newStoppedCompletionFixture(t)
	defer tx.Rollback(t.Context())
	execCleanupFixture(t, tx, `update recording_reservations set state = 'reserved' where recording_id = $1`, f.recordingID.Bytes())
	execCleanupFixture(t, tx, `delete from recording_jobs where recording_id = $1 and kind <> 'capture'`, f.recordingID.Bytes())
	execCleanupFixture(t, tx, `update tenants set recording_render_mode = 'automatic' where id = (select tenant_id from recordings where id = $1)`, f.recordingID.Bytes())
	failStoppedCompletion(t, tx, lease, "capture_completion_unavailable")
	places := func() (count int) {
		t.Helper()
		if err := tx.QueryRow(t.Context(), `select reserved_episodes from recording_capacity where id = 1`).Scan(&count); err != nil {
			t.Fatal(err)
		}
		return count
	}
	afterRetry := places()
	lease = claimStoppedCompletion(t, tx, f)
	repository := postgres.NewRecordingPipelineRepository(sqlc.New(tx)).WithTranscriptionEnabled(true)
	if completed, err := repository.CompleteCapture(t.Context(), lease, f.recordingID); err != nil || completed.State != recordingpipeline.JobStateSucceeded {
		t.Fatalf("complete the retried capture: state=%s err=%v", completed.State, err)
	}
	var queued string
	if err := tx.QueryRow(t.Context(), `select coalesce(string_agg(kind, ' ' order by kind), '') from recording_jobs
		where recording_id = $1 and kind <> 'capture' and state = 'pending'`, f.recordingID.Bytes()).Scan(&queued); err != nil {
		t.Fatal(err)
	}
	if queued != "render transcription" {
		t.Fatalf("queued after the capture = %q, want a render and a transcription", queued)
	}
	if now := places(); now != afterRetry {
		t.Fatalf("places taken = %d after completion, want %d: the place was given back twice", now, afterRetry)
	}
}
