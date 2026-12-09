package main

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/recorderfleet"
)

type scriptedReconciler struct {
	results []recorderfleet.Result
	calls   int
	cancel  context.CancelFunc
}

func (r *scriptedReconciler) Reconcile(context.Context) (recorderfleet.Result, error) {
	result := r.results[min(r.calls, len(r.results)-1)]
	r.calls++
	if r.calls == len(r.results) {
		r.cancel()
	}
	return result, nil
}

func TestAnUnchangedFleetIsReconciledQuietlyAndAChangeIsLogged(t *testing.T) {
	idle := recorderfleet.Result{Action: recorderfleet.ActionNone, Projection: recorderfleet.PoolProjection{AdmissionOpen: true, ReadyCapacity: 1, Reason: "ready"}}
	busy := idle
	busy.Projection.ReadyCapacity = 2
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	reconciler := &scriptedReconciler{results: []recorderfleet.Result{idle, idle, idle, busy, busy}, cancel: cancel}
	var logs bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelInfo}))
	if err := runLoop(ctx, time.Millisecond, reconciler, logger); err != nil {
		t.Fatal(err)
	}
	if got := strings.Count(logs.String(), "recorder fleet reconciled"); got != 2 {
		t.Fatalf("want one line for the first state and one for the change, got %d:\n%s", got, logs.String())
	}
}

func TestBudgetStateIgnoresTimesAndMissingHeaders(t *testing.T) {
	remaining := uint64(4000)
	if got := budgetValue(&remaining); got != 4000 {
		t.Fatalf("budgetValue = %d", got)
	}
	if got := budgetValue(nil); got != unknownBudget {
		t.Fatalf("budgetValue(nil) = %d", got)
	}
}
