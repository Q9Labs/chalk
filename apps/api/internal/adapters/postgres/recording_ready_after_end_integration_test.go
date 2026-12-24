package postgres_test

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres"
	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
	"github.com/q9labs/chalk/apps/api/internal/recordinglifecycle"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/recordingpresentation"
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

// A call can end before the first packets of its Recording are confirmed. Sync has closed the Recording by then, but the
// worker still holds that media and saves it only once its ready report is taken.
func TestMediaHeldWhenTheCallEndsStillGetsItsStart(t *testing.T) {
	ctx := t.Context()
	tx, repository, identity := newCaptureRetryFixture(t)
	freezer, err := recordingpresentation.NewFreezer(postgres.NewRecordingPresentationCompletionSourceRepository(sqlc.New(tx)), keptObjects{newPresentationManifestFailureStore()})
	if err != nil {
		t.Fatal(err)
	}
	repository = repository.WithRecordingPresentationFreezer(freezer)
	digest := sha256.Sum256([]byte("ready after end"))
	recordingID, startID, endID := identity.RecordingID.Bytes(), newCaptureRetryID(t), newCaptureRetryID(t)
	insertOperation := `insert into sync_external_operations(tenant_id,space_id,episode_id,external_operation_id,request_key,request_fingerprint,operation_name,recording_id,payload,status,completed_at)
		select tenant_id,space_id,episode_id,$2::uuid,'ready-after-end-'||$4::text,$3,$4::text,id,'{}','applied',now() from recordings where id=$1`
	execCleanupFixture(t, tx, insertOperation, recordingID, startID.Bytes(), digest[:], "start_recording")
	execCleanupFixture(t, tx, `insert into sync_recordings(tenant_id,space_id,episode_id,recording_id,status,generation,start_external_operation_id)
		select tenant_id,space_id,episode_id,id,'starting',1,$2 from recordings where id=$1`, recordingID, startID.Bytes())
	claim, err := repository.Claim(ctx, recordingpipeline.ClaimInput{
		ClaimRequestID: newCaptureRetryID(t), Kind: recordingpipeline.JobKindCapture, Owner: "worker", LeaseToken: "token", LeaseFor: time.Minute,
	})
	if err != nil || claim.Authority == nil || claim.LeaseExpiresAt == nil {
		t.Fatalf("claim capture: %+v err=%v", claim, err)
	}
	ready := recordinglifecycle.ReadyInput{
		Authority: recordinglifecycle.Authority{
			TenantID: identity.TenantID.String(), SpaceID: identity.SpaceID.String(), EpisodeID: identity.EpisodeID.String(),
			RecordingID: identity.RecordingID.String(), JobID: claim.ID.String(), AttemptCount: claim.AttemptCount,
			FencingGeneration: claim.FencingGeneration, CaptureEpoch: claim.CaptureEpoch, EnvelopeDigest: claim.Authority.EnvelopeDigest,
			LeaseOwner: "worker", LeaseToken: "token", LeaseExpiresAt: *claim.LeaseExpiresAt,
		},
		RequestKey: "ready-after-end-0001", ReadyAt: time.Now().UTC().Truncate(time.Microsecond),
	}

	// The call ends: the stop reaches the pipeline, then Sync closes the Recording that never became ready.
	if _, err := repository.RequestStop(ctx, identity.TenantID, identity.EpisodeID, identity.RecordingID, endID); err != nil {
		t.Fatalf("request stop: %v", err)
	}
	execCleanupFixture(t, tx, insertOperation, recordingID, endID.Bytes(), digest[:], "end_episode")
	execCleanupFixture(t, tx, `update episodes set status='ended' where id=$1`, identity.EpisodeID.Bytes())
	execCleanupFixture(t, tx, `update sync_recordings set status='stopped',completed_at=now() where recording_id=$1`, recordingID)

	lifecycle := postgres.NewRecordingLifecycleRepositoryWithTransactor(captureRetryTransaction{tx})
	for _, attempt := range []string{"first", "repeated"} {
		if _, err := lifecycle.PublishReady(ctx, ready); err != nil {
			t.Fatalf("%s ready report after the end: %v", attempt, err)
		}
	}
	var startedAt time.Time
	var sources, operations int
	if err := tx.QueryRow(ctx, `select capture_ready_at,
		(select count(*) from recording_presentation_sources where recording_id=$1),
		(select count(*) from sync_external_operations where recording_id=$1 and operation_name='recording_capture_ready')
		from recording_pipelines where recording_id=$1`, recordingID).Scan(&startedAt, &sources, &operations); err != nil {
		t.Fatal(err)
	}
	if !startedAt.Equal(ready.ReadyAt) || sources != 1 || operations != 0 {
		t.Fatalf("start=%v sources=%d ready operations for Sync=%d, want %v, 1 and 0", startedAt, sources, operations, ready.ReadyAt)
	}
	moved := ready
	moved.ReadyAt = ready.ReadyAt.Add(time.Second)
	if _, err := lifecycle.PublishReady(ctx, moved); !errors.Is(err, recordinglifecycle.ErrOperationConflict) {
		t.Fatalf("a second start: err=%v, want a conflict", err)
	}
	if _, err := lifecycle.PublishStopped(ctx, recordinglifecycle.StoppedInput{Authority: ready.Authority, RequestKey: "stopped-after-end", StoppedAt: ready.ReadyAt.Add(time.Second)}); err != nil {
		t.Fatalf("stopped report: %v", err)
	}
	bundleID, keyHandle := newCaptureRetryID(t), newCaptureRetryID(t)
	if _, err := repository.InsertBundle(ctx, recordingpipeline.BundleInput{
		ID: bundleID, TenantID: identity.TenantID, RecordingID: identity.RecordingID, CaptureJobID: claim.ID,
		FencingGeneration: claim.FencingGeneration, AttemptCount: claim.AttemptCount, LeaseToken: "token", LeaseOwner: "worker",
		CaptureEpoch: claim.CaptureEpoch, EnvelopeDigest: claim.Authority.EnvelopeDigest,
		ObjectKey:   fmt.Sprintf("tenants/%s/recordings/%s/capture/%d/bundles/0/%s.bundle", identity.TenantID, identity.RecordingID, claim.CaptureEpoch, bundleID),
		ContentType: "application/vnd.chalk.recording-bundle+json", Codec: "opus", ByteSize: 1, Checksum: digest[:], MonotonicEndMillis: 1000, MediaEndMillis: 1000,
	}); err != nil {
		t.Fatalf("save the held media: %v", err)
	}
	execCleanupFixture(t, tx, `insert into recording_data_keys(recording_id,capture_epoch,tenant_id,episode_id,job_id,attempt_count,fencing_generation,key_handle,environment,envelope_digest,encryption_context_digest,ciphertext_blob)
		select recording_id,$2,tenant_id,episode_id,id,attempt_count,fencing_generation,$3,'test',$4,$4,'key' from recording_jobs where recording_id=$1 and kind='capture'`, recordingID, claim.CaptureEpoch, keyHandle.Bytes(), digest[:])
	if _, err := repository.CompleteCapture(ctx, recordingpipeline.LeaseInput{
		JobID: claim.ID, AttemptCount: claim.AttemptCount, FencingGeneration: claim.FencingGeneration, CaptureEpoch: claim.CaptureEpoch,
		EnvelopeDigest: claim.Authority.EnvelopeDigest, LeaseToken: "token", LeaseOwner: "worker",
	}, newCaptureRetryID(t)); err != nil {
		t.Fatalf("complete the capture: %v", err)
	}
	var state, completeness string
	if err := tx.QueryRow(ctx, `select state,capture_completeness from recording_pipelines where recording_id=$1`, recordingID).Scan(&state, &completeness); err != nil || state != "capture_complete" || completeness != "complete" {
		t.Fatalf("the Recording is %q and %q, want capture_complete and complete: %v", state, completeness, err)
	}
}
