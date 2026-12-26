package postgres_test

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
)

const (
	budgetAttemptLimit = 10
	slowRetryPause     = 5 * time.Minute
)

// captureBudget runs one capture of a live class through real claims. The first attempt is leased and has stored nothing.
type captureBudget struct {
	tx         pgx.Tx
	f          transcriptionAllocationCleanupFixture
	queries    *sqlc.Queries
	repository postgres.RecordingPipelineRepository
	lease      recordingpipeline.LeaseInput
	sequence   int
	media      int
}

func newCaptureBudget(t *testing.T) *captureBudget {
	t.Helper()
	tx, f, _ := newTerminalCaptureCleanupFixture(t)
	t.Cleanup(func() { _ = tx.Rollback(context.Background()) })
	execCleanupFixture(t, tx, `insert into sync_episode_control(tenant_id,space_id,episode_id,folded_state,state_schema_version,state_digest,snapshot_bytes)
		select tenant_id,space_id,episode_id,'{}',1,$2,2 from recordings where id=$1`, f.recordingID.Bytes(), f.digest)
	execCleanupFixture(t, tx, `insert into sync_external_operations(tenant_id,space_id,episode_id,external_operation_id,request_key,request_fingerprint,operation_name,recording_id,payload,status,completed_at,journey_id,parent_journey_event_id)
		select tenant_id,space_id,episode_id,gen_random_uuid(),'budget-start-'||id::text,$2,'start_recording',id,'{}','applied',now(),$3,$1 from recordings where id=$1`, f.recordingID.Bytes(), f.digest, f.jobID.Bytes())
	execCleanupFixture(t, tx, `insert into sync_recordings(tenant_id,space_id,episode_id,recording_id,status,generation,start_external_operation_id)
		select tenant_id,space_id,episode_id,recording_id,'recording',1,external_operation_id from sync_external_operations where recording_id=$1`, f.recordingID.Bytes())
	execCleanupFixture(t, tx, `update recordings set status='pending' where id=$1`, f.recordingID.Bytes())
	execCleanupFixture(t, tx, `update recording_pipelines set capture_completed_at=null, capture_ready_at=now()-interval '1 minute' where recording_id=$1`, f.recordingID.Bytes())
	// The priority keeps claims on this job when another test left one pending.
	execCleanupFixture(t, tx, `update recording_jobs set attempt_limit=$2, priority=1000 where id=$1`, f.jobID.Bytes(), budgetAttemptLimit)
	execCleanupFixture(t, tx, `update tenants set recording_render_mode='automatic' where id=(select tenant_id from recordings where id=$1)`, f.recordingID.Bytes())
	queries := sqlc.New(tx)
	return &captureBudget{
		tx: tx, f: f, queries: queries,
		repository: postgres.NewRecordingPipelineRepositoryWithQueriesAndTransactor(queries, captureRetryTransaction{tx}, nil),
		lease: recordingpipeline.LeaseInput{
			JobID: f.jobID, AttemptCount: 1, FencingGeneration: 1, CaptureEpoch: 1,
			LeaseOwner: f.leaseOwner, LeaseToken: f.leaseToken, EnvelopeDigest: f.digest,
		},
	}
}

// store commits one piece of the attempt that holds the lease. A recorder asks for its epoch's key only when it has
// something to store, so an attempt that stores nothing leaves its epoch without a key.
func (b *captureBudget) store(t *testing.T, codec string) {
	t.Helper()
	execCleanupFixture(t, b.tx, `insert into recording_data_keys(recording_id,capture_epoch,tenant_id,episode_id,job_id,attempt_count,fencing_generation,key_handle,environment,envelope_digest,encryption_context_digest,ciphertext_blob)
		select recording_id,$2,tenant_id,episode_id,id,attempt_count,fencing_generation,gen_random_uuid(),'test',$3,$3,'budget-key' from recording_jobs where id=$1
		on conflict (recording_id, capture_epoch) do nothing`, b.f.jobID.Bytes(), b.lease.CaptureEpoch, b.f.digest)
	execCleanupFixture(t, b.tx, `insert into recording_bundles(id,tenant_id,recording_id,capture_job_id,sequence_number,fencing_generation,object_key,content_type,codec,byte_size,checksum,monotonic_start_millis,monotonic_end_millis,media_start_millis,media_end_millis)
		select gen_random_uuid(),tenant_id,recording_id,id,$2::bigint,fencing_generation,'budget/'||id::text||'/'||$2::bigint,'application/octet-stream',$3,1,$4,$2::bigint*1000,$2::bigint*1000+1000,$2::bigint*1000,$2::bigint*1000+1000
		from recording_jobs where id=$1`, b.f.jobID.Bytes(), b.sequence, codec, b.f.digest)
	b.sequence++
	if codec != "gap" {
		b.media++
	}
}

func (b *captureBudget) claim(t *testing.T) (sqlc.ClaimRecordingJobRow, error) {
	t.Helper()
	claimed, err := b.queries.ClaimRecordingJob(t.Context(), sqlc.ClaimRecordingJobParams{
		Kind: "capture", MaximumRenderSeconds: 7200, SupportsCompletionOnly: true,
		LeaseOwner: "budget-worker", LeaseToken: pgtype.Text{String: "budget-token", Valid: true},
		LeaseExpiresAt: pgtype.Timestamptz{Time: time.Now().Add(time.Minute), Valid: true},
	})
	if err != nil {
		return claimed, err
	}
	if claimed.ID.Bytes != b.f.jobID.Bytes() {
		t.Fatal("claimed another test's capture")
	}
	execCleanupFixture(t, b.tx, `insert into recording_job_attempt_authorities(job_id,attempt_count,fencing_generation,capture_epoch,claim_request_id,kind,lease_owner,lease_token,lease_expires_at,envelope_bytes,envelope_digest)
		select id,attempt_count,fencing_generation,$2,gen_random_uuid(),kind,lease_owner,lease_token,lease_expires_at,convert_to(jsonb_build_object('completion_only',$4::boolean)::text,'UTF8'),$3 from recording_jobs where id=$1`,
		b.f.jobID.Bytes(), claimed.CaptureEpoch, b.f.digest, claimed.CompletionOnly)
	b.lease = recordingpipeline.LeaseInput{
		JobID: b.f.jobID, AttemptCount: int(claimed.AttemptCount), FencingGeneration: claimed.FencingGeneration, CaptureEpoch: claimed.CaptureEpoch,
		LeaseOwner: claimed.LeaseOwner.String, LeaseToken: claimed.LeaseToken.String, EnvelopeDigest: b.f.digest,
	}
	return claimed, nil
}

func (b *captureBudget) claimMedia(t *testing.T) {
	t.Helper()
	previous := b.lease.CaptureEpoch
	claimed, err := b.claim(t)
	if err != nil || claimed.CompletionOnly || claimed.CaptureEpoch != previous+1 {
		t.Fatalf("attempt after %d must record the class again: claim=%+v err=%v", b.lease.AttemptCount, claimed, err)
	}
}

// endings are the two ways an attempt ends without a completion: the worker reports it, or its lease lapses.
var endings = map[string]func(*testing.T, *captureBudget) recordingpipeline.Job{
	"reported failure": func(t *testing.T, b *captureBudget) recordingpipeline.Job {
		t.Helper()
		job, err := b.repository.Fail(t.Context(), recordingpipeline.FailureInput{
			LeaseInput: b.lease, AvailableAt: time.Now().Add(-time.Minute), ErrorCode: "capture_attempt_failed", ErrorDetail: "budget test",
		})
		if err != nil {
			t.Fatalf("fail attempt %d: %v", b.lease.AttemptCount, err)
		}
		return job
	},
	"lapsed lease": func(t *testing.T, b *captureBudget) recordingpipeline.Job {
		t.Helper()
		execCleanupFixture(t, b.tx, `update recording_jobs set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1`, b.f.jobID.Bytes())
		return b.recover(t)
	},
}

func (b *captureBudget) recover(t *testing.T) recordingpipeline.Job {
	t.Helper()
	jobs, err := b.repository.RecoverExpired(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	for _, job := range jobs {
		if job.ID == b.f.jobID {
			return job
		}
	}
	t.Fatalf("maintenance did not touch the capture: %+v", jobs)
	return recordingpipeline.Job{}
}

// spendWithoutMedia runs attempts that store nothing and returns the last one's job.
func (b *captureBudget) spendWithoutMedia(t *testing.T, end func(*testing.T, *captureBudget) recordingpipeline.Job, attempts int) recordingpipeline.Job {
	t.Helper()
	var job recordingpipeline.Job
	for attempt := range attempts {
		b.claimMedia(t)
		if job = end(t, b); attempt < attempts-1 && job.State != recordingpipeline.JobStatePending {
			t.Fatalf("attempt %d without media ended the capture early: %s", attempt+1, job.State)
		}
	}
	return job
}

func (b *captureBudget) endClass(t *testing.T) {
	t.Helper()
	execCleanupFixture(t, b.tx, `update sync_recordings set status='stopped', completed_at=now() where recording_id=$1`, b.f.recordingID.Bytes())
	execCleanupFixture(t, b.tx, `update recording_pipelines set stop_requested_at=now(), stop_operation_id=gen_random_uuid() where recording_id=$1`, b.f.recordingID.Bytes())
}

// finish claims the ended class once more and completes it from the pieces it stored.
func (b *captureBudget) finish(t *testing.T, wantEpoch int64) {
	t.Helper()
	claimed, err := b.claim(t)
	if err != nil || !claimed.CompletionOnly || claimed.CaptureEpoch != wantEpoch {
		t.Fatalf("the ended class must be finished from epoch %d: claim=%+v err=%v", wantEpoch, claimed, err)
	}
	completed, err := postgres.NewRecordingPipelineRepository(b.queries).WithTranscriptionEnabled(true).CompleteCapture(t.Context(), b.lease, b.f.recordingID)
	if err != nil || completed.State != recordingpipeline.JobStateSucceeded {
		t.Fatalf("finish from stored pieces: job=%+v err=%v", completed, err)
	}
	var completeness string
	var pieces int
	var keyed bool
	var followUps int
	if err := b.tx.QueryRow(t.Context(), `select capture_completeness, capture_media_bundle_count,
		exists(select 1 from recording_data_keys keys where keys.recording_id=pipelines.recording_id and keys.capture_epoch=pipelines.capture_epoch),
		(select count(*) from recording_jobs jobs where jobs.recording_id=pipelines.recording_id and jobs.kind in ('render','transcription') and jobs.state='pending')
		from recording_pipelines pipelines where recording_id=$1`, b.f.recordingID.Bytes()).Scan(&completeness, &pieces, &keyed, &followUps); err != nil {
		t.Fatal(err)
	}
	if completeness != "partial" || pieces != b.media || !keyed || followUps != 2 {
		t.Fatalf("want an incomplete recording of all %d pieces that is exported and transcribed: completeness=%s pieces=%d keyed=%v follow-up jobs=%d", b.media, completeness, pieces, keyed, followUps)
	}
}

func (b *captureBudget) states(t *testing.T) (recording, reservation string, reservationEnds time.Time) {
	t.Helper()
	if err := b.tx.QueryRow(t.Context(), `select recordings.status, reservations.state, reservations.ends_at from recordings
		join recording_reservations reservations on reservations.recording_id=recordings.id where recordings.id=$1`, b.f.recordingID.Bytes()).Scan(&recording, &reservation, &reservationEnds); err != nil {
		t.Fatal(err)
	}
	return recording, reservation, reservationEnds
}

func (b *captureBudget) queuedForTheFleet(t *testing.T, at time.Time) int32 {
	t.Helper()
	row, err := b.queries.GetRecordingFleetDemand(t.Context(), sqlc.GetRecordingFleetDemandParams{
		Role: "capture", ObservedAt: pgtype.Timestamptz{Time: at, Valid: true}, OwnCapture: true, RecordingCap: 100,
	})
	if err != nil {
		t.Fatal(err)
	}
	return row.QueuedJobs
}
