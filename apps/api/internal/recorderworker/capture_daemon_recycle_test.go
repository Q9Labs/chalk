package recorderworker

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/capturesignaling"
	"github.com/q9labs/chalk/apps/api/internal/recordingpipeline"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// recycleControl hands out its claims in order and then has no work. It records what the daemon reports.
type recycleControl struct {
	CaptureControlPlane
	mu        sync.Mutex
	claims    []ClaimResult
	claimed   int
	failed    []recordingpipeline.FailureInput
	completed []utilities.ID
}

func (c *recycleControl) ClaimJob(context.Context, utilities.ID, time.Duration) (ClaimResult, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.claims) == 0 {
		return ClaimResult{}, ErrNoWork
	}
	claim := c.claims[0]
	c.claims = c.claims[1:]
	c.claimed++
	return claim, nil
}

func (c *recycleControl) Fail(_ context.Context, input recordingpipeline.FailureInput) (recordingpipeline.Job, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.failed = append(c.failed, input)
	return recordingpipeline.Job{}, nil
}

func (c *recycleControl) Complete(_ context.Context, input recordingpipeline.LeaseInput) (recordingpipeline.Job, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.completed = append(c.completed, input.JobID)
	return recordingpipeline.Job{}, nil
}

func (c *recycleControl) counts() (claimed, failed, completed int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.claimed, len(c.failed), len(c.completed)
}

// recycleAttempt fails with a Close that cannot clean up once the other slot holds its capture, or runs until
// released.
type recycleAttempt struct {
	broken  bool
	held    chan struct{}
	release chan struct{}
}

func (a *recycleAttempt) Run(ctx context.Context) error {
	if a.broken {
		select {
		case <-a.held:
			return errors.New("media stopped")
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	close(a.held)
	select {
	case <-a.release:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (a *recycleAttempt) Close(context.Context) error {
	if a.broken {
		return errors.New("cleanup failed")
	}
	return nil
}
func (*recycleAttempt) RenewLease(capturesignaling.WorkerLease) error    { return nil }
func (*recycleAttempt) Observed() *recordingpipeline.CaptureObservations { return nil }

func (f recycleFactory) NewCaptureAttempt(_ context.Context, claim ClaimResult) (CaptureAttempt, error) {
	return &recycleAttempt{broken: claim.ClaimRequestID.String() == recycleBrokenClaim, held: f.held, release: f.release}, nil
}

type recycleFactory struct{ held, release chan struct{} }

const recycleBrokenClaim = "88888888-8888-4888-8888-888888888888"

// A slot whose attempt fails to clean up must not shrink the worker until someone restarts it, as it once did. The
// worker stops taking captures, lets the capture another slot holds finish and commit, and then returns an error, so
// its unit starts a clean process with every slot.
func TestASlotWhoseCleanupFailsRecyclesTheWorkerAfterItsOtherCapturesFinish(t *testing.T) {
	now := time.Now().UTC()
	broken := tapTestClaim(t, now)
	broken.ClaimRequestID = captureTestID(t, recycleBrokenClaim)
	held := tapTestClaim(t, now)
	control := &recycleControl{claims: []ClaimResult{broken, held}}
	release := make(chan struct{})
	daemon, err := NewCaptureDaemon(control, recycleFactory{held: make(chan struct{}), release: release}, CaptureDaemonConfig{
		Slots: 2, NoWorkWait: 5 * time.Millisecond, AttemptShutdown: time.Second,
		After: func(time.Duration) <-chan time.Time { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- daemon.Run(t.Context()) }()

	waitRecycle(t, "the broken attempt's failure report", func() bool { _, failed, _ := control.counts(); return failed == 1 })
	waitRecycle(t, "admission to close", func() bool { return daemon.ReadyCapacity() == 0 })
	select {
	case err := <-done:
		t.Fatalf("the worker stopped while another slot still held a capture: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	if claimed, _, _ := control.counts(); claimed != 2 {
		t.Fatalf("the worker made %d claims, want the two it held and none after the cleanup failure", claimed)
	}

	close(release)
	select {
	case err := <-done:
		if !errors.Is(err, errCaptureSlotRetired) {
			t.Fatalf("the worker returned %v, want the cleanup failure so its unit restarts it", err)
		}
		if expectedDaemonDrainError(err) {
			t.Fatalf("the readiness reporter would read %v as a clean drain and leave the process running", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the worker did not return after its last capture finished")
	}
	if claimed, failed, completed := control.counts(); claimed != 2 || failed != 1 || completed != 1 {
		t.Fatalf("claimed %d failed %d completed %d, want 2, 1 and 1: the held capture must commit", claimed, failed, completed)
	}
}

func waitRecycle(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// A colocated worker retries on the node that holds the call, so the first retries come quickly; later ones keep the
// outage spacing so a long outage still spreads the job's attempts over minutes.
func TestCaptureRetriesBackOffFromSecondsToTheConfiguredDelay(t *testing.T) {
	for attempt, want := range map[int]time.Duration{1: 5 * time.Second, 2: 15 * time.Second, 3: 30 * time.Second, 9: 30 * time.Second} {
		if got := captureRetryDelay(DefaultCaptureAttemptRetryDelay, attempt); got != want {
			t.Errorf("attempt %d waits %s, want %s", attempt, got, want)
		}
	}
	if got := captureRetryDelay(time.Millisecond, 1); got != time.Millisecond {
		t.Errorf("a shorter configured delay %s is not a ceiling: got %s", time.Millisecond, got)
	}
}
