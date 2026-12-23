package recorderworker

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync/atomic"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/recorderprotocol"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
)

const (
	completionFailureCode     = "capture_completion_failed"
	completionUnavailableCode = "capture_completion_unavailable"
	// longestCompletionWait spaces the requests of one claim, longestCompletionRetryDelay the claims themselves: about
	// 150 requests over the day the API retries, where 1.5 s apart they were 438 in eleven minutes.
	longestCompletionWait       = 30 * time.Second
	longestCompletionRetryDelay = 10 * time.Minute
)

// completeCapture asks the API to finish a stopped capture whose pieces are all stored. Right after the capture it repeats
// a failed request, waiting twice as long each time, so a request that itself strains the database gets rarer. A retry
// claim sends one request: the job goes back to wait between tries, so it holds no capture slot meanwhile.
func (d *CaptureDaemon) completeCapture(ctx context.Context, lease recordingpipeline.LeaseInput, expiresAt time.Time, retry bool) error {
	timeout := d.config.CompletionTimeout
	if retry {
		timeout = min(timeout, DefaultCompletionRetry)
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	result := make(chan error, 1)
	var last atomic.Pointer[error]
	timedOut := func() error {
		cause := ctx.Err()
		if answer := last.Load(); answer != nil {
			cause = errors.Join(cause, *answer)
		}
		return completionStageError{stage: "api_complete", outcome: "timed_out", cause: cause}
	}
	// Freezing the presentation performs object I/O; preserve the same capture
	// authority while it runs, without starting another media attempt.
	go func() { result <- d.requestCompletion(ctx, lease, retry, &last) }()
	for {
		select {
		case err := <-result:
			if err != nil {
				if ctx.Err() != nil {
					return timedOut()
				}
				return completionStageError{stage: "api_complete", outcome: "returned", cause: err}
			}
			return nil
		case <-ctx.Done():
			return timedOut()
		case <-d.config.After(d.config.HeartbeatInterval):
			job, err := d.heartbeat(ctx, lease, expiresAt)
			if err != nil {
				return completionStageError{stage: "lease_renewal", outcome: "returned", cause: err}
			}
			if _, err := renewedCaptureLease(lease, job, d.config.Lease, d.config.Now().UTC()); err != nil {
				return completionStageError{stage: "lease_renewal", outcome: "returned", cause: err}
			}
			expiresAt = job.LeaseExpiresAt.UTC()
		}
	}
}

// requestCompletion keeps in last what the API last said, or the first fault while it says nothing: a timeout would
// otherwise hide the answer that kept the retries going.
func (d *CaptureDaemon) requestCompletion(ctx context.Context, lease recordingpipeline.LeaseInput, retry bool, last *atomic.Pointer[error]) error {
	for wait := d.config.ClaimRetryWait; ; wait = min(2*wait, longestCompletionWait) {
		err := captureOperation(func() error { _, err := d.control.Complete(ctx, lease); return err })
		if err == nil || retry || !errors.Is(err, ErrControlPlaneRetryable) {
			return err
		}
		var httpErr HTTPError
		if errors.As(err, &httpErr) || last.Load() == nil {
			last.Store(&err)
		}
		if waitErr := d.config.Wait(ctx, wait); waitErr != nil {
			return errors.Join(err, waitErr)
		}
	}
}

type completionStageError struct {
	stage   string
	outcome string
	cause   error
}

func (e completionStageError) Error() string {
	return "capture completion " + e.stage + " " + e.outcome
}
func (e completionStageError) Unwrap() error { return e.cause }

func completionFailureDetail(err error) string {
	stage, outcome, class, status, apiCode := "api_complete", "returned", "unknown", 0, ""
	var stageErr completionStageError
	if errors.As(err, &stageErr) {
		stage, outcome = stageErr.stage, stageErr.outcome
	}
	var httpErr HTTPError
	var transportErr TransportError
	var protocolErr ProtocolError
	switch {
	case errors.As(err, &httpErr):
		class, status, apiCode = "http", httpErr.Status, httpErr.Code
	case errors.Is(err, context.DeadlineExceeded):
		class = "deadline"
	case errors.As(err, &transportErr):
		class = "transport"
	case errors.As(err, &protocolErr):
		class = "protocol"
	case errors.Is(err, ErrControlPlaneFenced):
		class = "fenced"
	}
	detail := fmt.Sprintf("stage=%s outcome=%s error_class=%s http_status=%d", stage, outcome, class, status)
	if apiCode != "" {
		detail += " api_error_code=" + apiCode
	}
	return detail
}

func (d *CaptureDaemon) reportCompletionFailure(ctx context.Context, lease recordingpipeline.LeaseInput, cause error) error {
	reportCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), d.config.RelinquishTimeout)
	defer cancel()
	errorCode := completionFailureCode
	if completionUnavailable(cause) {
		errorCode = completionUnavailableCode
	}
	var httpErr HTTPError
	if errors.As(cause, &httpErr) && httpErr.Code == recorderprotocol.CodeCaptureStopPublicationFailed {
		errorCode = "capture_stop_publication_failed"
	}
	failure := recordingpipeline.FailureInput{
		LeaseInput: lease, AvailableAt: d.config.Now().UTC().Add(captureRetryDelay(longestCompletionRetryDelay, lease.AttemptCount)),
		ErrorCode: errorCode, ErrorDetail: completionFailureDetail(cause),
	}
	for {
		_, reportErr := d.control.Fail(reportCtx, failure)
		if reportErr == nil {
			return nil
		}
		if !errors.Is(reportErr, ErrControlPlaneRetryable) {
			return fmt.Errorf("report capture completion failure (%s): %w", completionFailureDetail(cause), reportErr)
		}
		if d.config.Wait(reportCtx, d.config.ClaimRetryWait) != nil {
			// The API puts the job back by itself once the lease runs out.
			slog.WarnContext(ctx, "recording completion failure was not reported", "event", "recording.completion_failure_unreported", "detail", completionFailureDetail(cause))
			return nil
		}
	}
}

// completionUnavailable reports whether completion failed because the API was away or the worker stopped, and not because
// of the capture. The API retries those for a day after the stop; any other failure keeps its limit of three retries.
func completionUnavailable(cause error) bool {
	return errors.Is(cause, ErrControlPlaneRetryable) || errors.Is(cause, context.DeadlineExceeded) || errors.Is(cause, context.Canceled)
}
