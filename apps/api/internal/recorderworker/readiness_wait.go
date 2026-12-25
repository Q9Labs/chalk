package recorderworker

import (
	"context"
	"errors"
	"log/slog"
	"time"
)

// controlPlaneRetry spaces the questions of a starting worker while the API is unreachable.
const controlPlaneRetry = 2 * time.Second

// AwaitControlPlane returns once the API answers this worker, however long that takes. A worker that starts while the API
// is away waits here instead of exiting and being started again every few seconds. It runs before the worker asks where its
// logs go, because that question is asked only once. The API's own refusals, a revocation included, return at once.
//
// It asks with the report a stopping worker sends, so the API counts on no capacity before the worker opens admission.
func (r *ReadinessReporter) AwaitControlPlane(ctx context.Context) error {
	started, waited := time.Now(), false
	for {
		_, err := r.publish(ctx, false)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil && !errors.Is(err, ErrControlPlaneRetryable) {
			return readinessFailure("reach the control plane", err)
		}
		if err == nil {
			if waited {
				slog.InfoContext(ctx, "recorder control plane answers again", "event", "recorder.control_plane_reached", "waited_seconds", int(time.Since(started).Seconds()))
			}
			return nil
		}
		if !waited {
			slog.WarnContext(ctx, "recorder control plane does not answer; waiting for it", "event", "recorder.control_plane_unreachable", "error", err)
			waited = true
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-r.after(controlPlaneRetry):
		}
	}
}
