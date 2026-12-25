package recordingpipeline

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// claimQueue is a recording queue in memory. Embedding the nil Repository fails the test on any other call.
type claimQueue struct {
	Repository
	due       bool
	claimable bool
	looks     int
	claims    int
}

func (q *claimQueue) ClaimDue(context.Context, ClaimInput, time.Duration) (bool, error) {
	q.looks++
	return q.due, nil
}

func (q *claimQueue) Claim(context.Context, ClaimInput) (Job, error) {
	q.claims++
	if !q.claimable {
		return Job{}, ErrJobNotFound
	}
	return Job{Kind: JobKindCapture}, nil
}

type claimWake struct {
	listening bool
	signal    chan struct{}
}

func (w *claimWake) SubscribeJobs(JobKind) (<-chan struct{}, func()) { return w.signal, func() {} }
func (w *claimWake) Listening() bool                                 { return w.listening }

func TestAnEmptyClaimWaitsForWork(t *testing.T) {
	for _, test := range []struct {
		name          string
		queue         claimQueue
		notListening  bool
		during        func(*claimQueue, *claimWake)
		wantWait      time.Duration
		wantErr       error
		looks, claims int
	}{
		{name: "nothing queued looks once and never opens a claim", wantWait: ClaimHold, wantErr: ErrJobNotFound, looks: 1},
		{name: "a job queued during the wait is claimed at once", during: func(queue *claimQueue, wake *claimWake) {
			queue.due, queue.claimable = true, true
			wake.signal <- struct{}{}
		}, wantWait: time.Second, looks: 2, claims: 1},
		{name: "a job another worker took first leaves the claim waiting", during: func(_ *claimQueue, wake *claimWake) {
			wake.signal <- struct{}{}
		}, wantWait: ClaimHold, wantErr: ErrJobNotFound, looks: 2},
		{name: "a job already queued is claimed at once", queue: claimQueue{due: true, claimable: true}, looks: 1, claims: 1},
		{name: "a due job this worker may not take answers at once", queue: claimQueue{due: true}, wantErr: ErrJobNotFound, looks: 1, claims: 1},
		{name: "a wake that is not listening answers at once", notListening: true, wantErr: ErrJobNotFound, looks: 1},
		{name: "a wake that stops listening ends the wait", during: func(_ *claimQueue, wake *claimWake) {
			wake.listening = false
			wake.signal <- struct{}{}
		}, wantWait: time.Second, wantErr: ErrJobNotFound, looks: 2},
	} {
		t.Run(test.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				queue := test.queue
				wake := &claimWake{listening: !test.notListening, signal: make(chan struct{}, 1)}
				if test.during != nil {
					time.AfterFunc(time.Second, func() { test.during(&queue, wake) })
				}
				started := time.Now()
				_, err := NewService(&queue).WithJobWake(wake).Claim(t.Context(), claimWaitInput(t))
				if !errors.Is(err, test.wantErr) {
					t.Fatalf("claim error = %v, want %v", err, test.wantErr)
				}
				if waited := time.Since(started); waited != test.wantWait {
					t.Errorf("claim answered after %v, want %v", waited, test.wantWait)
				}
				if queue.looks != test.looks || queue.claims != test.claims {
					t.Errorf("claim looked %d times and claimed %d times, want %d and %d", queue.looks, queue.claims, test.looks, test.claims)
				}
			})
		})
	}
}

func TestAWaitingClaimEndsWithItsRequest(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, hangUp := context.WithTimeout(t.Context(), time.Second)
		defer hangUp()
		wake := &claimWake{listening: true, signal: make(chan struct{}, 1)}
		started := time.Now()
		_, err := NewService(&claimQueue{}).WithJobWake(wake).Claim(ctx, claimWaitInput(t))
		if !errors.Is(err, context.DeadlineExceeded) || time.Since(started) != time.Second {
			t.Fatalf("claim ended after %v with %v", time.Since(started), err)
		}
	})
}

func claimWaitInput(t *testing.T) ClaimInput {
	t.Helper()
	id, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	return ClaimInput{ManagedWorker: true, ClaimRequestID: id, Kind: JobKindCapture, Owner: "worker", LeaseToken: "token", LeaseFor: time.Minute}
}
