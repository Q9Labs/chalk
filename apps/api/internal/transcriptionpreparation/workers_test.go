package transcriptionpreparation

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/recorderworker"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

type pipelineFake struct {
	mu     sync.Mutex
	claims []recordingpipeline.ClaimInput
	claim  func(recordingpipeline.ClaimInput) (recordingpipeline.Job, error)
	fails  []recordingpipeline.FailureInput
}

func (p *pipelineFake) Claim(_ context.Context, input recordingpipeline.ClaimInput) (recordingpipeline.Job, error) {
	p.mu.Lock()
	p.claims = append(p.claims, input)
	p.mu.Unlock()
	return p.claim(input)
}

func (p *pipelineFake) Heartbeat(context.Context, recordingpipeline.LeaseInput) (recordingpipeline.Job, error) {
	return recordingpipeline.Job{}, nil
}

func (p *pipelineFake) Fail(_ context.Context, input recordingpipeline.FailureInput) (recordingpipeline.Job, error) {
	p.fails = append(p.fails, input)
	return recordingpipeline.Job{}, nil
}

func (p *pipelineFake) claimed() []recordingpipeline.ClaimInput {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]recordingpipeline.ClaimInput(nil), p.claims...)
}

type authorityFake struct{ Authority }

func discardLogger() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

// The in-process worker leases only transcription jobs, never as a managed
// recorder node, and reads an empty queue as no work rather than a failure.
func TestControlClaimsOnlyTranscriptionAsAnUnmanagedWorker(t *testing.T) {
	pipeline := &pipelineFake{claim: func(recordingpipeline.ClaimInput) (recordingpipeline.Job, error) {
		return recordingpipeline.Job{}, recordingpipeline.ErrJobNotFound
	}}
	request, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	_, err = control{pipeline: pipeline, owner: "api-owner", logger: discardLogger()}.ClaimJob(t.Context(), request, Lease)
	if !errors.Is(err, recorderworker.ErrNoWork) {
		t.Fatalf("empty queue claim error = %v, want NoWorkError", err)
	}
	claims := pipeline.claimed()
	if len(claims) != 1 {
		t.Fatalf("claims = %d", len(claims))
	}
	claim := claims[0]
	if claim.Kind != recordingpipeline.JobKindTranscription || claim.ManagedWorker || claim.Owner != "api-owner" || claim.LeaseFor != Lease || claim.ClaimRequestID != request || claim.LeaseToken == "" {
		t.Fatalf("claim input = %+v", claim)
	}
}

// A failure code from an attempt is sanitized before it reaches the job row.
func TestControlSanitizesFailureCodes(t *testing.T) {
	pipeline := &pipelineFake{}
	input := recordingpipeline.FailureInput{ErrorCode: "AccessDenied bucket-secret"}
	if _, err := (control{pipeline: pipeline, logger: discardLogger()}).Fail(t.Context(), input); err != nil {
		t.Fatal(err)
	}
	if len(pipeline.fails) != 1 || pipeline.fails[0].ErrorCode != recordingpipeline.SanitizeRenderFailureCode(input.ErrorCode) {
		t.Fatalf("failed with %+v", pipeline.fails)
	}
}

// Zero workers is the kill switch: Run returns without claiming anything.
func TestRunWithNoWorkersClaimsNothing(t *testing.T) {
	if err := Run(t.Context(), nil, nil, Config{Workers: 0}); err != nil {
		t.Fatal(err)
	}
}

// Every worker polls the queue, and cancelling the API's context stops them all.
func TestRunPollsWithEveryWorkerAndStopsOnCancel(t *testing.T) {
	pipeline := &pipelineFake{claim: func(recordingpipeline.ClaimInput) (recordingpipeline.Job, error) {
		return recordingpipeline.Job{}, recordingpipeline.ErrJobNotFound
	}}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() {
		done <- Run(ctx, pipeline, authorityFake{}, Config{Workers: 3, Environment: "test", WorkRoot: t.TempDir(), Logger: discardLogger()})
	}()
	deadline := time.Now().Add(5 * time.Second)
	for len(pipeline.claimed()) < 3 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	owners := make(map[string]bool)
	for _, claim := range pipeline.claimed() {
		owners[claim.Owner] = true
	}
	if len(owners) != 3 {
		t.Fatalf("claims came from %d owners, want 3", len(owners))
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not stop after cancel")
	}
}
