package postgres_test

import (
	"errors"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/recordinglifecycle"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
)

// The first attempt saved media and died, and the second was still connecting when the class ended: it ends as a normal
// stop, with nothing saved and no key of its own. The Recording must still be transcribed, and so must the one behind it.
func TestAnAttemptStillConnectingAtTheEndLeavesATranscribableRecording(t *testing.T) {
	t.Run("the second attempt has no key", func(t *testing.T) { transcribeAfterASecondAttempt(t, false) })
	t.Run("the second attempt has a key", func(t *testing.T) { transcribeAfterASecondAttempt(t, true) })
}

func transcribeAfterASecondAttempt(t *testing.T, keyed bool) {
	t.Helper()
	ctx := t.Context()
	tx, repository, identity := newCaptureRetryFixture(t)
	call := newRecordedCall(t, tx, repository, identity)
	repository, identity = newCaptureRetryRecording(t, tx)
	behind := newRecordedCall(t, tx, repository, identity)

	call.record(t)
	call.failAttempt(t)
	call.attempt(t)
	if call.lease.CaptureEpoch != 2 {
		t.Fatalf("the second attempt has epoch %d, want 2", call.lease.CaptureEpoch)
	}
	if keyed {
		call.key(t)
	}
	call.finish(t)
	behind.record(t)
	behind.finish(t)

	var completeness string
	if err := call.tx.QueryRow(ctx, `select capture_completeness from recording_pipelines where recording_id=$1`, call.RecordingID.Bytes()).Scan(&completeness); err != nil || completeness != "complete" {
		t.Fatalf("the Recording is %q, want complete: %v", completeness, err)
	}
	execCleanupFixture(t, call.tx, `update recording_jobs set priority=1000, available_at=now()-interval '1 minute' where recording_id=$1 and kind='transcription'`, call.RecordingID.Bytes())
	execCleanupFixture(t, call.tx, `update recording_jobs set priority=1000 where recording_id=$1 and kind='transcription'`, behind.RecordingID.Bytes())

	for _, want := range []struct {
		name string
		call *recordedCall
	}{{"the Recording with two attempts", call}, {"the Recording behind it", behind}} {
		claim, err := call.repository.Claim(ctx, recordingpipeline.ClaimInput{
			ClaimRequestID: newCaptureRetryID(t), Kind: recordingpipeline.JobKindTranscription, Owner: "transcriber", LeaseToken: "token", LeaseFor: time.Minute,
		})
		switch {
		case errors.Is(err, recordingpipeline.ErrJobNotFound):
			t.Errorf("%s: no transcription can be claimed", want.name)
		case err != nil:
			t.Errorf("%s: claim its transcription: %v", want.name, err)
		case claim.RecordingID != want.call.RecordingID:
			t.Errorf("%s: another Recording was claimed", want.name)
		}
	}
}

// record runs an attempt that becomes ready and saves media.
func (c *recordedCall) record(t *testing.T) {
	t.Helper()
	// The priority keeps claims on this capture when another test left one pending.
	execCleanupFixture(t, c.tx, `update recording_jobs set priority=1000 where recording_id=$1`, c.RecordingID.Bytes())
	c.repository = c.repository.WithTranscriptionEnabled(true)
	c.attempt(t)
	if _, err := c.lifecycle.PublishReady(t.Context(), c.ready); err != nil {
		t.Fatalf("ready report: %v", err)
	}
	c.save(t, "opus")
	c.key(t)
}

func (c *recordedCall) failAttempt(t *testing.T) {
	t.Helper()
	if _, err := c.repository.Fail(t.Context(), recordingpipeline.FailureInput{
		LeaseInput: c.lease, AvailableAt: time.Now().Add(-time.Minute), ErrorCode: "capture_attempt_failed", ErrorDetail: "the call server closed the connection",
	}); err != nil {
		t.Fatalf("fail the attempt: %v", err)
	}
}

// finish ends the class, and the attempt that holds the lease ends as a normal stop.
func (c *recordedCall) finish(t *testing.T) {
	t.Helper()
	c.end(t)
	if _, err := c.lifecycle.PublishStopped(t.Context(), recordinglifecycle.StoppedInput{Authority: c.ready.Authority, RequestKey: "stopped-at-the-end", StoppedAt: time.Now().UTC().Truncate(time.Microsecond)}); err != nil {
		t.Fatalf("stopped report: %v", err)
	}
	if _, err := c.repository.CompleteCapture(t.Context(), c.lease, newCaptureRetryID(t)); err != nil {
		t.Fatalf("complete the capture: %v", err)
	}
}
