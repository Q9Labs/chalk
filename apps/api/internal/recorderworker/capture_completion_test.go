package recorderworker

import (
	"context"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// failingCompletionControl answers completions with completeErr and the first failReports failure reports with a 500.
type failingCompletionControl struct {
	completeErr error
	failReports int
	completions int
	reports     []recordingpipeline.FailureInput
}

func (*failingCompletionControl) ClaimJob(context.Context, utilities.ID, time.Duration) (ClaimResult, error) {
	return ClaimResult{}, ErrNoWork
}

func (*failingCompletionControl) Heartbeat(context.Context, recordingpipeline.LeaseInput) (recordingpipeline.Job, error) {
	return recordingpipeline.Job{}, errors.New("the heartbeat is not due in this test")
}

func (*failingCompletionControl) RelinquishCapture(context.Context, recordingpipeline.LeaseInput) (recordingpipeline.Job, error) {
	return recordingpipeline.Job{}, nil
}

func (c *failingCompletionControl) Complete(context.Context, recordingpipeline.LeaseInput) (recordingpipeline.Job, error) {
	c.completions++
	return recordingpipeline.Job{}, c.completeErr
}

func (c *failingCompletionControl) Fail(_ context.Context, input recordingpipeline.FailureInput) (recordingpipeline.Job, error) {
	c.reports = append(c.reports, input)
	if len(c.reports) <= c.failReports {
		return recordingpipeline.Job{}, HTTPError{Status: http.StatusInternalServerError, Retryable: true}
	}
	return recordingpipeline.Job{}, nil
}

// completionTestDaemon counts the time a completion would wait instead of waiting, up to the completion timeout.
func completionTestDaemon(t *testing.T, control *failingCompletionControl, now time.Time) *CaptureDaemon {
	t.Helper()
	waited := time.Duration(0)
	daemon, err := NewCaptureDaemon(control, recycleFactory{}, CaptureDaemonConfig{
		Now:   func() time.Time { return now },
		After: func(time.Duration) <-chan time.Time { return nil },
		Wait: func(_ context.Context, wait time.Duration) error {
			if waited += wait; waited > DefaultCaptureCompletion {
				return context.DeadlineExceeded
			}
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	return daemon
}

var errAPIFault = HTTPError{Status: http.StatusInternalServerError, Code: "internal.error", Retryable: true}

func completionRetryClaim(t *testing.T, now time.Time, attempt int) ClaimResult {
	t.Helper()
	claim := tapTestClaim(t, now)
	claim.Envelope.CompletionOnly, claim.Envelope.AttemptCount = true, attempt
	return claim
}

func TestARetriedCompletionSendsOneRequestAndGivesTheJobBack(t *testing.T) {
	now := time.Now().UTC()
	for attempt, want := range map[int]time.Duration{2: 15 * time.Second, 5: 405 * time.Second, 40: 10 * time.Minute} {
		control := &failingCompletionControl{completeErr: errAPIFault}
		if err := completionTestDaemon(t, control, now).runClaim(t.Context(), completionRetryClaim(t, now, attempt)); err != nil {
			t.Fatal(err)
		}
		if control.completions != 1 || len(control.reports) != 1 {
			t.Fatalf("attempt %d sent %d completions and %d reports, want one of each", attempt, control.completions, len(control.reports))
		}
		if report := control.reports[0]; report.ErrorCode != completionUnavailableCode || report.AvailableAt.Sub(now) != want {
			t.Fatalf("attempt %d reported %s, back after %s; want %s after %s", attempt, report.ErrorCode, report.AvailableAt.Sub(now), completionUnavailableCode, want)
		}
	}
}

func TestCompletionAfterACaptureWaitsLongerEachTime(t *testing.T) {
	now := time.Now().UTC()
	control := &failingCompletionControl{completeErr: errAPIFault}
	daemon := completionTestDaemon(t, control, now)
	err := daemon.completeCapture(t.Context(), recordingpipeline.LeaseInput{}, now.Add(time.Minute), false)
	if !completionUnavailable(err) {
		t.Fatalf("err = %v, want the API's fault", err)
	}
	// One every second would be 300 in the same five minutes.
	if control.completions < 10 || control.completions > 15 {
		t.Fatalf("sent %d completions in five minutes, want 10 to 15", control.completions)
	}
}

func TestACompletionTheAPIRejectsKeepsItsLimit(t *testing.T) {
	now := time.Now().UTC()
	control := &failingCompletionControl{completeErr: HTTPError{Status: http.StatusUnprocessableEntity, Code: "recording.invalid_completion_source", Terminal: true}}
	if err := completionTestDaemon(t, control, now).runClaim(t.Context(), completionRetryClaim(t, now, 2)); err != nil {
		t.Fatal(err)
	}
	if len(control.reports) != 1 || control.reports[0].ErrorCode != completionFailureCode {
		t.Fatalf("reports = %+v, want one %s", control.reports, completionFailureCode)
	}
}

func TestAFailedCompletionIsReportedThroughAnAPIFault(t *testing.T) {
	now := time.Now().UTC()
	control := &failingCompletionControl{completeErr: errAPIFault, failReports: 2}
	if err := completionTestDaemon(t, control, now).runClaim(t.Context(), completionRetryClaim(t, now, 2)); err != nil {
		t.Fatalf("the capture slot stopped with %v because its report failed", err)
	}
	if len(control.reports) != 3 {
		t.Fatalf("sent %d reports, want two refused and one taken", len(control.reports))
	}
}
