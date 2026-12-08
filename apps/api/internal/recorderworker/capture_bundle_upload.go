package recorderworker

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"time"
)

// uploadRetryWait waits between upload attempts; a test replaces it to run without real time.
var uploadRetryWait = func(ctx context.Context, wait time.Duration) error {
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

const (
	firstUploadRetryWait = 500 * time.Millisecond
	maxUploadRetryWait   = 10 * time.Second
	// The signed URL expires with the bundle's allocation, and the commit must land before that too. The
	// object client gives an upload 30 s, so no retry starts in the last minute, leaving 30 s to commit.
	uploadRetryMargin = time.Minute
)

// bundleObjectMissing reports the API's answer to a commit whose object never reached storage, so the
// writer uploads it again.
func bundleObjectMissing(err error) bool {
	var status HTTPError
	return errors.As(err, &status) && status.Code == "bundle.object_missing"
}

// uploadPendingObject puts the sealed object in storage, retrying a transport failure or a retryable status
// (429 or 5xx) while the allocation leaves time to commit. The URL only creates the object, so a retry after
// a lost response gets 412: the object is already stored, and the commit that follows checks its bytes. Each
// failure is logged with its status class, never the URL.
func (w *captureBundleWriter) uploadPendingObject(ctx context.Context, upload CaptureObjectUpload) error {
	deadline := upload.Upload.SignedURL.ExpiresAt.Add(-uploadRetryMargin)
	wait := firstUploadRetryWait
	for attempt := 1; ; attempt++ {
		err := w.attempt.objects.Upload(ctx, upload)
		var status HTTPError
		if err == nil || errors.As(err, &status) && status.Status == http.StatusPreconditionFailed {
			return nil
		}
		retryable := errors.Is(err, ErrControlPlaneRetryable)
		slog.WarnContext(ctx, "recording bundle upload failed", "event", "recording.bundle.upload_failed",
			"sequence", upload.Upload.Reservation.Sequence, "attempt", attempt, "status_class", uploadStatusClass(err), "retrying", retryable && time.Now().Add(wait).Before(deadline))
		if !retryable || !time.Now().Add(wait).Before(deadline) {
			return err
		}
		if waitErr := uploadRetryWait(ctx, wait); waitErr != nil {
			return errors.Join(err, waitErr)
		}
		wait = min(2*wait, maxUploadRetryWait)
	}
}

// uploadStatusClass names how an upload failed without any provider text: 4xx, 5xx, timeout or transport.
func uploadStatusClass(err error) string {
	var status HTTPError
	var timeout interface{ Timeout() bool }
	switch {
	case errors.As(err, &status) && status.Status >= 500:
		return "5xx"
	case errors.As(err, &status):
		return "4xx"
	case errors.Is(err, context.DeadlineExceeded) || errors.Is(err, os.ErrDeadlineExceeded) || errors.As(err, &timeout) && timeout.Timeout():
		return "timeout"
	default:
		return "transport"
	}
}
