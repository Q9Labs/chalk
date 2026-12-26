package main

import (
	"context"
	"errors"
	"log/slog"

	"github.com/q9labs/chalk/apps/api/internal/recorderworker"
)

// runProcess records as the only process of its worker, until it is stopped or another process takes the worker over.
func runProcess(ctx context.Context, control *recorderworker.ControlPlaneClient, certificateFile string, reporter *recorderworker.ReadinessReporter, daemon *recorderworker.CaptureDaemon) error {
	processCtx, err := recorderworker.TakeWorker(ctx, control, certificateFile)
	if err != nil {
		return err
	}
	err = reporter.Run(processCtx, daemon)
	if cause := context.Cause(processCtx); errors.Is(cause, recorderworker.ErrProcessReplaced) {
		slog.ErrorContext(ctx, "recorder stops: another recorder process took over this worker", "event", "recorder_process.replaced", "error", err)
		return cause
	}
	return err
}
