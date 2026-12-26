package postgres_test

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/obs"
	"github.com/q9labs/chalk/apps/api/internal/recordinglifecycle"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
	"github.com/q9labs/chalk/apps/api/internal/recordings"
)

// keptObjects keeps every object.
type keptObjects struct {
	*presentationManifestFailureStore
}

func (s keptObjects) PutObject(_ context.Context, input objectstorage.PutObjectInput) (objectstorage.Object, error) {
	body, err := io.ReadAll(input.Body)
	s.objects[input.Key] = body
	return objectstorage.Object{Key: input.Key, ETag: "etag", VersionID: "version", ContentType: input.ContentType, Size: int64(len(body))}, err
}

// recordedCall is a class with its Recording and the capture attempt that holds the lease.
type recordedCall struct {
	captureplane.CaptureIdentity
	tx         pgx.Tx
	repository postgres.RecordingPipelineRepository
	lifecycle  postgres.RecordingLifecycleRepository
	lease      recordingpipeline.LeaseInput
	ready      recordinglifecycle.ReadyInput
}

const insertCallOperation = `insert into sync_external_operations(tenant_id,space_id,episode_id,external_operation_id,request_key,request_fingerprint,operation_name,recording_id,payload,status,completed_at)
	select tenant_id,space_id,episode_id,$2::uuid,'ready-after-end-'||$4::text,$3,$4::text,id,'{}','applied',now() from recordings where id=$1`

func newRecordedCall(t *testing.T, tx pgx.Tx, repository postgres.RecordingPipelineRepository, identity captureplane.CaptureIdentity) *recordedCall {
	t.Helper()
	freezer, err := recordingpresentation.NewFreezer(postgres.NewRecordingPresentationCompletionSourceRepository(sqlc.New(tx)), keptObjects{newPresentationManifestFailureStore()})
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256([]byte("ready after end"))
	recordingID, startID := identity.RecordingID.Bytes(), newCaptureRetryID(t)
	execCleanupFixture(t, tx, insertCallOperation, recordingID, startID.Bytes(), digest[:], "start_recording")
	execCleanupFixture(t, tx, `insert into sync_recordings(tenant_id,space_id,episode_id,recording_id,status,generation,start_external_operation_id)
		select tenant_id,space_id,episode_id,id,'starting',1,$2 from recordings where id=$1`, recordingID, startID.Bytes())
	return &recordedCall{
		CaptureIdentity: identity, tx: tx, repository: repository.WithRecordingPresentationFreezer(freezer),
		lifecycle: postgres.NewRecordingLifecycleRepositoryWithTransactor(captureRetryTransaction{tx}),
	}
}

// attempt starts the next capture attempt.
func (c *recordedCall) attempt(t *testing.T) {
	t.Helper()
	claim, err := c.repository.Claim(t.Context(), recordingpipeline.ClaimInput{
		ClaimRequestID: newCaptureRetryID(t), Kind: recordingpipeline.JobKindCapture, Owner: "worker", LeaseToken: "token", LeaseFor: time.Minute,
	})
	if err != nil || claim.Authority == nil || claim.LeaseExpiresAt == nil || claim.RecordingID != c.RecordingID {
		t.Fatalf("claim capture: %+v err=%v", claim, err)
	}
	c.lease = recordingpipeline.LeaseInput{
		JobID: claim.ID, AttemptCount: claim.AttemptCount, FencingGeneration: claim.FencingGeneration, CaptureEpoch: claim.CaptureEpoch,
		EnvelopeDigest: claim.Authority.EnvelopeDigest, LeaseToken: "token", LeaseOwner: "worker",
	}
	c.ready = recordinglifecycle.ReadyInput{
		Authority: recordinglifecycle.Authority{
			TenantID: c.TenantID.String(), SpaceID: c.SpaceID.String(), EpisodeID: c.EpisodeID.String(),
			RecordingID: c.RecordingID.String(), JobID: claim.ID.String(), AttemptCount: claim.AttemptCount,
			FencingGeneration: claim.FencingGeneration, CaptureEpoch: claim.CaptureEpoch, EnvelopeDigest: claim.Authority.EnvelopeDigest,
			LeaseOwner: "worker", LeaseToken: "token", LeaseExpiresAt: *claim.LeaseExpiresAt,
		},
		RequestKey: "ready-after-end-0001", ReadyAt: time.Now().UTC().Truncate(time.Microsecond),
	}
}

// end ends the class: the stop reaches the pipeline, then Sync closes the Recording.
func (c *recordedCall) end(t *testing.T) {
	t.Helper()
	endID, digest := newCaptureRetryID(t), sha256.Sum256([]byte("ready after end"))
	if _, err := c.repository.RequestStop(t.Context(), c.TenantID, c.EpisodeID, c.RecordingID, endID); err != nil {
		t.Fatalf("request stop: %v", err)
	}
	execCleanupFixture(t, c.tx, insertCallOperation, c.RecordingID.Bytes(), endID.Bytes(), digest[:], "end_episode")
	execCleanupFixture(t, c.tx, `update episodes set status='ended' where id=$1`, c.EpisodeID.Bytes())
	execCleanupFixture(t, c.tx, `update sync_recordings set status='stopped',completed_at=now() where recording_id=$1`, c.RecordingID.Bytes())
}

// newEndedBeforeReady is a live capture whose call ended before its Recording became ready, so Sync has closed the Recording.
func newEndedBeforeReady(t *testing.T) *recordedCall {
	t.Helper()
	tx, repository, identity := newCaptureRetryFixture(t)
	call := newRecordedCall(t, tx, repository, identity)
	call.attempt(t)
	call.end(t)
	return call
}

// key stores the key of the attempt. A recorder asks for it only when it has something to save.
func (c *recordedCall) key(t *testing.T) {
	t.Helper()
	keyHandle, digest := newCaptureRetryID(t), sha256.Sum256([]byte("held media key"))
	execCleanupFixture(t, c.tx, `insert into recording_data_keys(recording_id,capture_epoch,tenant_id,episode_id,job_id,attempt_count,fencing_generation,key_handle,environment,envelope_digest,encryption_context_digest,ciphertext_blob)
		select recording_id,$2,tenant_id,episode_id,id,attempt_count,fencing_generation,$3,'test',$4,$4,'key' from recording_jobs where recording_id=$1 and kind='capture'`, c.RecordingID.Bytes(), c.lease.CaptureEpoch, keyHandle.Bytes(), digest[:])
}

// save commits one piece; the codec "gap" says that no media came for its time.
func (c *recordedCall) save(t *testing.T, codec string) {
	t.Helper()
	bundleID, digest := newCaptureRetryID(t), sha256.Sum256([]byte("held media"))
	if _, err := c.repository.InsertBundle(t.Context(), recordingpipeline.BundleInput{
		ID: bundleID, TenantID: c.TenantID, RecordingID: c.RecordingID, CaptureJobID: c.lease.JobID,
		FencingGeneration: c.lease.FencingGeneration, AttemptCount: c.lease.AttemptCount, LeaseToken: c.lease.LeaseToken, LeaseOwner: c.lease.LeaseOwner,
		CaptureEpoch: c.lease.CaptureEpoch, EnvelopeDigest: c.lease.EnvelopeDigest,
		ObjectKey:   fmt.Sprintf("tenants/%s/recordings/%s/capture/%d/bundles/0/%s.bundle", c.TenantID, c.RecordingID, c.lease.CaptureEpoch, bundleID),
		ContentType: "application/vnd.chalk.recording-bundle+json", Codec: codec, ByteSize: 1, Checksum: digest[:], MonotonicEndMillis: 1000, MediaEndMillis: 1000,
	}); err != nil {
		t.Fatalf("save a piece of %s: %v", codec, err)
	}
}

// The worker still holds the first media when such a call ends, and saves it only once its ready report is taken.
func TestMediaHeldWhenTheCallEndsStillGetsItsStart(t *testing.T) {
	ctx := t.Context()
	call := newEndedBeforeReady(t)
	recordingID := call.RecordingID.Bytes()
	for _, attempt := range []string{"first", "repeated"} {
		if _, err := call.lifecycle.PublishReady(ctx, call.ready); err != nil {
			t.Fatalf("%s ready report after the end: %v", attempt, err)
		}
	}
	var startedAt time.Time
	var sources, operations int
	if err := call.tx.QueryRow(ctx, `select capture_ready_at,
		(select count(*) from recording_presentation_sources where recording_id=$1),
		(select count(*) from sync_external_operations where recording_id=$1 and operation_name='recording_capture_ready')
		from recording_pipelines where recording_id=$1`, recordingID).Scan(&startedAt, &sources, &operations); err != nil {
		t.Fatal(err)
	}
	if !startedAt.Equal(call.ready.ReadyAt) || sources != 1 || operations != 0 {
		t.Fatalf("start=%v sources=%d ready operations for Sync=%d, want %v, 1 and 0", startedAt, sources, operations, call.ready.ReadyAt)
	}
	moved := call.ready
	moved.ReadyAt = moved.ReadyAt.Add(time.Second)
	if _, err := call.lifecycle.PublishReady(ctx, moved); !errors.Is(err, recordinglifecycle.ErrOperationConflict) {
		t.Fatalf("a second start: err=%v, want a conflict", err)
	}
	if _, err := call.lifecycle.PublishStopped(ctx, recordinglifecycle.StoppedInput{Authority: call.ready.Authority, RequestKey: "stopped-after-end", StoppedAt: moved.ReadyAt}); err != nil {
		t.Fatalf("stopped report: %v", err)
	}
	call.save(t, "opus")
	call.key(t)
	if _, err := call.repository.CompleteCapture(ctx, call.lease, newCaptureRetryID(t)); err != nil {
		t.Fatalf("complete the capture: %v", err)
	}
	var state, completeness string
	if err := call.tx.QueryRow(ctx, `select state,capture_completeness from recording_pipelines where recording_id=$1`, recordingID).Scan(&state, &completeness); err != nil || state != "capture_complete" || completeness != "complete" {
		t.Fatalf("the Recording is %q and %q, want capture_complete and complete: %v", state, completeness, err)
	}
}

// The held media can still come to nothing once its start is stored. The Recording then ends without media: it does not
// stay open, and it counts no recorded time. One that saved media and then failed still counts.
func TestAStartAfterTheEndWithoutMediaEndsTheRecording(t *testing.T) {
	obs.Configure(obs.Config{Module: "api", Env: "test", SourceID: "src-test"})
	complete := func(t *testing.T, call *recordedCall) error {
		_, err := call.repository.CompleteCapture(t.Context(), call.lease, newCaptureRetryID(t))
		return err
	}
	fail := func(t *testing.T, call *recordedCall, terminal bool) error {
		_, err := call.repository.Fail(t.Context(), recordingpipeline.FailureInput{
			LeaseInput: call.lease, AvailableAt: time.Now(), ErrorCode: "capture_attempt_failed", ErrorDetail: "bundle refused", Terminal: terminal,
		})
		return err
	}
	for _, scenario := range []struct {
		name     string
		end      func(*testing.T, *recordedCall) error
		wantCode string
		counted  time.Duration
	}{
		{name: "nothing was saved", end: complete, wantCode: "capture_empty"},
		{name: "only a gap was saved", end: func(t *testing.T, call *recordedCall) error {
			call.save(t, "gap")
			return complete(t, call)
		}, wantCode: "capture_empty"},
		{name: "the media was refused", end: func(t *testing.T, call *recordedCall) error {
			if err := fail(t, call, false); err != nil {
				return err
			}
			_, err := call.repository.RecoverExpired(t.Context())
			return err
		}, wantCode: "capture_stopped_before_completion"},
		{name: "media was saved before the failure", end: func(t *testing.T, call *recordedCall) error {
			call.save(t, "opus")
			return fail(t, call, true)
		}, wantCode: "capture_attempt_failed", counted: time.Minute},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			ctx := t.Context()
			call := newEndedBeforeReady(t)
			if _, err := call.lifecycle.PublishReady(ctx, call.ready); err != nil {
				t.Fatal(err)
			}
			// The whole test has one database time, so the start moves back to leave time that could count.
			execCleanupFixture(t, call.tx, `update recording_pipelines set capture_ready_at=now()-interval '1 minute' where recording_id=$1`, call.RecordingID.Bytes())
			if err := scenario.end(t, call); err != nil {
				t.Fatal(err)
			}
			facts := readRecordingFacts(t, call.tx, call.RecordingID)
			if facts.status != "failed" || facts.pipelineState != "terminal_failure" || facts.failureCode == nil || *facts.failureCode != scenario.wantCode {
				t.Fatalf("the Recording says %+v, want failed as %s", facts, scenario.wantCode)
			}
			if _, message := publicRecordingFailure(t, call.tx, call.RecordingID); message != "The recording capture did not complete." {
				t.Fatalf("the API says %q", message)
			}
			queries := sqlc.New(call.tx)
			checkUsage := func(when string) {
				t.Helper()
				now := time.Now()
				usage, err := queries.GetTenantRecordingUsage(ctx, sqlc.GetTenantRecordingUsageParams{
					TenantID: cleanupUUID(call.TenantID), ObservedAt: pgtype.Timestamptz{Time: now.Add(time.Hour), Valid: true}, DayStart: pgtype.Timestamptz{Time: now.Add(-time.Hour), Valid: true},
				})
				if err != nil || usage.ActiveCount != 0 || usage.RecordingSeconds != scenario.counted.Seconds() {
					t.Fatalf("%s: usage %+v (%v), want no live recording and %s recorded", when, usage, err, scenario.counted)
				}
			}
			checkUsage("failed")
			if err := recordings.NewService(postgres.NewRecordingRepositoryWithPool(queries, nestedTransactor{call.tx})).Delete(ctx, call.TenantID, call.RecordingID, "api_key:55555555-5555-4555-8555-555555555555"); err != nil {
				t.Fatalf("delete the Recording: %v", err)
			}
			checkUsage("deleted")
		})
	}
}
