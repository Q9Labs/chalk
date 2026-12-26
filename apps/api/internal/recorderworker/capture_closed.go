package recorderworker

import (
	"context"
	"errors"
	"io"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/capturesignaling"
)

// When a class ends, the call server closes every connection at the moment the API learns of the stop, and the recorder
// may see its tracks close first. captureStopWait is how long it then asks whether the class has ended.
const captureStopWait = 2 * time.Second

// captureClosedError is a track that closed while the class went on. The next attempt starts no later for the time the
// recorder spent asking.
type captureClosedError struct {
	cause error
	asked time.Duration
}

func (e captureClosedError) Error() string { return e.cause.Error() }
func (e captureClosedError) Unwrap() error { return e.cause }

// closed says what failure of the media means. A closed track is the normal end of a class that has stopped. Everything
// else stays the failure it is.
func (r *captureReview) closed(ctx context.Context, failure error) error {
	if errors.Is(failure, capturesignaling.ErrMediaStopped) || !errors.Is(failure, io.EOF) && r.attempt.peer.Error() == nil {
		return failure
	}
	began := r.attempt.config.Now()
	r.awaitStop(ctx)
	switch {
	case r.plan.StopState() != captureplan.StopStateRunning:
		return capturesignaling.ErrMediaStopped
	case ctx.Err() != nil:
		return ctx.Err()
	default:
		return captureClosedError{cause: failure, asked: r.attempt.config.Now().Sub(began)}
	}
}

// awaitStop asks for newer plans until one stops the capture. An API that does not answer in time has not stopped it.
func (r *captureReview) awaitStop(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, captureStopWait)
	defer cancel()
	for r.plan.StopState() == captureplan.StopStateRunning && ctx.Err() == nil {
		answer, err := r.attempt.waitForPlan(ctx, r.plan.Revision(), captureStopWait)
		if err != nil || r.settle(answer) != nil {
			return // the writer reports its own failure when it closes
		}
	}
}

// captureRetryAt is when the next attempt may start after cause ended this one.
func captureRetryAt(now time.Time, delay time.Duration, cause error) time.Time {
	var closed captureClosedError
	if errors.As(cause, &closed) {
		delay = max(delay-closed.asked, 0)
	}
	return now.Add(delay)
}
