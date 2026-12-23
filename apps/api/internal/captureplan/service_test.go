package captureplan

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// countingRepository answers ErrNoChange until next is set, then returns next once.
type countingRepository struct {
	reconciles atomic.Int64
	next       atomic.Pointer[error]
}

func (r *countingRepository) Reconcile(context.Context, WaitInput) (Plan, error) {
	r.reconciles.Add(1)
	if next := r.next.Swap(nil); next != nil {
		return Plan{}, *next
	}
	return Plan{}, ErrNoChange
}

func (r *countingRepository) Held(context.Context, WaitInput) (Plan, error) {
	return Plan{}, ErrRepositoryUnavailable
}

func (r *countingRepository) EndedAgo(context.Context, Plan, []TrackSnapshot, bool) (map[PublicationReference]time.Duration, error) {
	return nil, ErrRepositoryUnavailable
}

func (r *countingRepository) answer(err error) { r.next.Store(&err) }

type fakeWake struct {
	listening atomic.Bool
	mu        sync.Mutex
	signal    chan struct{}
	keys      []utilities.ID
}

func (w *fakeWake) Subscribe(keys ...utilities.ID) (<-chan struct{}, func()) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.signal = make(chan struct{}, 1)
	w.keys = keys
	return w.signal, func() {}
}

func (w *fakeWake) Listening() bool { return w.listening.Load() }

func (w *fakeWake) wake() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.signal <- struct{}{}
}

func waitInputFixture(t *testing.T, maxWait time.Duration) WaitInput {
	t.Helper()
	ids := make([]utilities.ID, 5)
	for i := range ids {
		id, err := utilities.NewID()
		if err != nil {
			t.Fatal(err)
		}
		ids[i] = id
	}
	return WaitInput{
		PlanHandle: PlanHandle(ids[0].String()), TenantID: ids[1], SpaceID: ids[2], EpisodeID: ids[3], RecordingID: ids[4],
		JobID: ids[0], AttemptCount: 1, FencingGeneration: 1, CaptureEpoch: captureplane.CaptureEpoch(1),
		EnvelopeDigest: append(make([]byte, 31), 1), LeaseOwner: "worker", LeaseToken: "token",
		LeaseExpiresAt: time.Now().Add(time.Minute), AfterRevision: 1, MaxWait: maxWait,
	}
}

func TestWaitWhileListeningReconcilesOnceWhenNothingChanges(t *testing.T) {
	repository := &countingRepository{}
	wake := &fakeWake{}
	wake.listening.Store(true)
	input := waitInputFixture(t, 2*time.Second)
	started := time.Now()
	_, err := NewService(repository, wake).Wait(t.Context(), input)
	if !errors.Is(err, ErrWaitTimeout) {
		t.Fatalf("idle wait must time out: %v", err)
	}
	if elapsed := time.Since(started); elapsed < 2*time.Second || elapsed > 2500*time.Millisecond {
		t.Fatalf("idle wait must last MaxWait: %v", elapsed)
	}
	// On master this was 21 reconciles: one every 100 ms plus one at the deadline.
	if got := repository.reconciles.Load(); got != 1 {
		t.Fatalf("an idle 2 s wait reconciled %d times, want 1", got)
	}
	if len(wake.keys) != 2 || wake.keys[0] != input.EpisodeID || wake.keys[1] != input.RecordingID {
		t.Fatalf("wait must subscribe to its Episode and Recording: %v", wake.keys)
	}
}

func TestWaitReconcilesWhenWoken(t *testing.T) {
	repository := &countingRepository{}
	wake := &fakeWake{}
	wake.listening.Store(true)
	service := NewService(repository, wake)
	done := make(chan error, 1)
	go func() {
		_, err := service.Wait(t.Context(), waitInputFixture(t, 10*time.Second))
		done <- err
	}()
	for repository.reconciles.Load() == 0 {
		time.Sleep(time.Millisecond)
	}
	repository.answer(ErrPlanAuthorityMismatch)
	woken := time.Now()
	wake.wake()
	select {
	case err := <-done:
		if !errors.Is(err, ErrPlanAuthorityMismatch) {
			t.Fatalf("woken wait must return what the reconcile found: %v", err)
		}
		if elapsed := time.Since(woken); elapsed > 50*time.Millisecond {
			t.Fatalf("woken wait took %v to reconcile", elapsed)
		}
	case <-time.After(time.Second):
		t.Fatal("wake did not reach the wait")
	}
	if got := repository.reconciles.Load(); got != 2 {
		t.Fatalf("reconciles = %d, want 2", got)
	}
}

func TestWaitFallsBackToReconcilingWhileListening(t *testing.T) {
	repository := &countingRepository{}
	wake := &fakeWake{}
	wake.listening.Store(true)
	service := NewService(repository, wake)
	service.fallback = 100 * time.Millisecond
	if _, err := service.Wait(t.Context(), waitInputFixture(t, 450*time.Millisecond)); !errors.Is(err, ErrWaitTimeout) {
		t.Fatal(err)
	}
	// 0, 100, 200, 300, 400 ms; the last 50 ms reach the deadline without a final reconcile.
	if got := repository.reconciles.Load(); got != 5 {
		t.Fatalf("an unforeseen writer must still converge within the fallback: reconciles = %d, want 5", got)
	}
}

func TestWaitPollsWhileTheWakeIsNotListening(t *testing.T) {
	for name, wake := range map[string]Wake{"no wake": nil, "degraded wake": &fakeWake{}} {
		t.Run(name, func(t *testing.T) {
			repository := &countingRepository{}
			if _, err := NewService(repository, wake).Wait(t.Context(), waitInputFixture(t, 500*time.Millisecond)); !errors.Is(err, ErrWaitTimeout) {
				t.Fatal(err)
			}
			// Unchanged from master: every 100 ms and once more at the deadline.
			if got := repository.reconciles.Load(); got < 5 || got > 6 {
				t.Fatalf("a wait without a listening wake must poll every 100 ms: reconciles = %d", got)
			}
		})
	}
}

func TestWaitEndsOnLeaseExpiryAndCancellation(t *testing.T) {
	wake := &fakeWake{}
	wake.listening.Store(true)
	input := waitInputFixture(t, 10*time.Second)
	input.LeaseExpiresAt = time.Now().Add(150 * time.Millisecond)
	if _, err := NewService(&countingRepository{}, wake).Wait(t.Context(), input); !errors.Is(err, ErrLeaseExpired) {
		t.Fatalf("wait must end when the lease expires: %v", err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()
	if _, err := NewService(&countingRepository{}, wake).Wait(ctx, waitInputFixture(t, 10*time.Second)); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("wait must end with its context: %v", err)
	}
}
