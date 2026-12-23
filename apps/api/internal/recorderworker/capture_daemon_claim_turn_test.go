package recorderworker

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// turnControl counts how often the worker asks for work, and has none until the test opens it.
type turnControl struct {
	recycleControl
	asks atomic.Int32
	open atomic.Bool
}

func (c *turnControl) ClaimJob(ctx context.Context, id utilities.ID, lease time.Duration) (ClaimResult, error) {
	c.asks.Add(1)
	if !c.open.Load() {
		return ClaimResult{}, ErrNoWork
	}
	return c.recycleControl.ClaimJob(ctx, id, lease)
}

type turnFactory struct{ release chan struct{} }

func (f turnFactory) NewCaptureAttempt(context.Context, ClaimResult) (CaptureAttempt, error) {
	return &recycleAttempt{held: make(chan struct{}), release: f.release}, nil
}

// A worker beside the SFU asks four times a second, and every ask is a database transaction, so its idle slots must
// share one round of asking. Calls that start together must still all be taken in that round, not one per wait.
func TestIdleSlotsShareOneRoundOfAskingAndTakeCallsThatStartTogether(t *testing.T) {
	now := time.Now().UTC()
	control := &turnControl{recycleControl: recycleControl{claims: []ClaimResult{tapTestClaim(t, now), tapTestClaim(t, now), tapTestClaim(t, now)}}}
	release, round := make(chan struct{}), make(chan struct{})
	var waiting atomic.Int32
	daemon, err := NewCaptureDaemon(control, turnFactory{release: release}, CaptureDaemonConfig{
		Slots: 8,
		Wait: func(ctx context.Context, _ time.Duration) error {
			waiting.Add(1)
			defer waiting.Add(-1)
			select {
			case <-round:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		},
		After: func(time.Duration) <-chan time.Time { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	done := make(chan error, 1)
	go func() { done <- daemon.Run(ctx) }()

	waitRecycle(t, "the first round of asking", func() bool { return waiting.Load() > 0 })
	time.Sleep(50 * time.Millisecond) // long enough for the other slots to ask too, if they could
	if asks := control.asks.Load(); asks != 1 {
		t.Fatalf("eight idle slots asked %d times in one round, want 1", asks)
	}

	control.open.Store(true)
	round <- struct{}{}
	waitRecycle(t, "all three calls in one round", func() bool { claimed, _, _ := control.counts(); return claimed == 3 })
	waitRecycle(t, "a free slot to wait again", func() bool { return waiting.Load() == 1 })
	if asks := control.asks.Load(); asks != 5 {
		t.Fatalf("the worker asked %d times, want 5: one empty round, three calls, and one more that found nothing", asks)
	}

	close(release)
	waitRecycle(t, "the calls to finish", func() bool { _, _, completed := control.counts(); return completed == 3 })
	stop()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the worker did not stop")
	}
}
