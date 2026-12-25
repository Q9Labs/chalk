package postgres_test

import (
	"context"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
)

// A recorder that asks before any class records gets the class the moment its recording is queued, and a second idle
// recorder keeps waiting.
func TestAnIdleRecorderTakesAClassTheMomentItIsQueued(t *testing.T) {
	server := newCallServer(t, 2)
	service := recordingpipeline.NewService(server.repository).WithJobWake(runCapturePlanWake(t, server.pool))
	type answer struct {
		job recordingpipeline.Job
		err error
		at  time.Time
	}
	answers := make(chan answer, 1)
	ctx, hangUp := context.WithCancel(t.Context())
	defer hangUp()
	go func() {
		job, err := service.Claim(ctx, captureClaim(t, server.recorder))
		answers <- answer{job, err, time.Now()}
	}()
	select {
	case early := <-answers:
		t.Fatalf("a claim with nothing queued answered %s (%v) without waiting", early.job.RecordingID, early.err)
	case <-time.After(300 * time.Millisecond):
	}
	class := server.start(t, true)
	queued := time.Now()
	select {
	case got := <-answers:
		if got.err != nil || got.job.RecordingID != class.recording {
			t.Fatalf("the waiting recorder took %s (%v), want %s", got.job.RecordingID, got.err, class.recording)
		}
		if late := got.at.Sub(queued); late > capturePlanWakeLatency {
			t.Fatalf("the waiting recorder took the class %v after it was queued", late)
		}
	case <-time.After(time.Second):
		t.Fatal("the queued class never reached the waiting recorder")
	}
}

func TestAClaimIsDueOnlyWhenItCouldFindAJob(t *testing.T) {
	server := newCallServer(t, 2)
	idle := captureClaim(t, server.recorder)
	due := func(when string, input recordingpipeline.ClaimInput, want bool) {
		t.Helper()
		if got, err := server.repository.ClaimDue(t.Context(), input, recordingpipeline.ClaimHold); err != nil || got != want {
			t.Fatalf("%s: a claim is due = %t (%v), want %t", when, got, err, want)
		}
	}
	due("nothing is queued", idle, false)
	class := server.start(t, true)
	due("a class is queued", idle, true)
	render := idle
	render.Kind = recordingpipeline.JobKindRender
	due("only a class is queued and a render worker asks", render, false)

	setAvailable := func(at string) {
		t.Helper()
		runWaitingSQL(t, server.pool, `update recording_jobs set available_at = now() + $2::interval where recording_id = $1`, class.recording.Bytes(), at)
	}
	setAvailable("1 hour")
	due("the class starts in an hour", idle, false)
	setAvailable("2 seconds")
	due("the class starts within the wait", idle, true)
	setAvailable("-1 second")

	taken := captureClaim(t, server.recorder)
	if job, err := server.repository.Claim(t.Context(), taken); err != nil || job.RecordingID != class.recording {
		t.Fatalf("the recorder took %s (%v), want %s", job.RecordingID, err, class.recording)
	}
	due("the only class is taken", idle, false)
	due("the worker repeats the claim that took it", taken, true)
}

// Heartbeats and results are the writes a busy recorder makes all day, so they must not wake the idle ones.
func TestOnlyAPendingJobWakesAWaitingClaim(t *testing.T) {
	server := newCallServer(t, 2)
	wake := runCapturePlanWake(t, server.pool)
	class := server.start(t, true)
	captures, unsubscribe := wake.SubscribeJobs(recordingpipeline.JobKindCapture)
	defer unsubscribe()
	renders, unsubscribeRenders := wake.SubscribeJobs(recordingpipeline.JobKindRender)
	defer unsubscribeRenders()
	woke := func() bool {
		select {
		case <-captures:
			return true
		case <-time.After(capturePlanWakeLatency):
			return false
		}
	}
	for woke() { // starting the class queued a job, which may still be on its way here
	}
	runWaitingSQL(t, server.pool, `update recording_jobs set updated_at = now() where recording_id = $1`, class.recording.Bytes())
	if !woke() {
		t.Fatal("a pending job did not wake the claims waiting for its kind")
	}
	if _, err := server.repository.Claim(t.Context(), captureClaim(t, server.recorder)); err != nil {
		t.Fatal(err)
	}
	runWaitingSQL(t, server.pool, `update recording_jobs set updated_at = now() where recording_id = $1`, class.recording.Bytes())
	if woke() {
		t.Fatal("a write to a leased job woke the claims waiting for its kind")
	}
	select {
	case <-renders:
		t.Fatal("a capture job woke a render worker")
	default:
	}
}

func captureClaim(t *testing.T, recorder string) recordingpipeline.ClaimInput {
	t.Helper()
	return recordingpipeline.ClaimInput{
		ClaimRequestID: newCaptureRetryID(t), Kind: recordingpipeline.JobKindCapture, Owner: recorder,
		LeaseToken: newCaptureRetryID(t).String(), LeaseFor: time.Hour, SupportsCompletionOnly: true,
	}
}
