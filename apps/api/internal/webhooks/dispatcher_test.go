package webhooks

import (
	"context"
	"errors"
	"slices"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

const endpointCap = 4

// queueRepository keeps deliveries in memory and leases them like Postgres does, at most 4 per endpoint.
type queueRepository struct {
	mu                    sync.Mutex
	queued                []Claim
	leased                map[utilities.ID]Claim
	completed             []utilities.ID
	claims                int
	writes, mostWrites    int
	writeTime             time.Duration
	claimedAfterCanceling bool
}

func (r *queueRepository) add(t *testing.T, receiver string, count int) {
	t.Helper()
	endpoint := mustNewID(t)
	for range count {
		// The test protector passes the URL through, so it can name the receiver.
		r.queued = append(r.queued, Claim{EndpointID: endpoint, DeliveryID: mustNewID(t), EventID: mustNewID(t), URLCiphertext: []byte(receiver)})
	}
}

func (r *queueRepository) Claim(ctx context.Context, _ string, limit int, _ time.Duration) ([]Claim, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.claims++
	r.claimedAfterCanceling = r.claimedAfterCanceling || ctx.Err() != nil
	active := map[utilities.ID]int{}
	for _, claim := range r.leased {
		active[claim.EndpointID]++
	}
	var claims, rest []Claim
	for _, claim := range r.queued {
		if len(claims) < limit && active[claim.EndpointID] < endpointCap {
			active[claim.EndpointID]++
			r.leased[claim.DeliveryID] = claim
			claims = append(claims, claim)
		} else {
			rest = append(rest, claim)
		}
	}
	r.queued = rest
	return claims, nil
}

func (r *queueRepository) write(ctx context.Context) error {
	r.mu.Lock()
	r.writes++
	r.mostWrites = max(r.mostWrites, r.writes)
	r.mu.Unlock()
	time.Sleep(r.writeTime)
	r.mu.Lock()
	r.writes--
	r.mu.Unlock()
	return ctx.Err()
}

func (r *queueRepository) RecordAttemptTrace(ctx context.Context, _ Claim, _, _ string) error {
	return r.write(ctx)
}

func (r *queueRepository) Complete(ctx context.Context, claim Claim, _ AttemptResult) error {
	if err := r.write(ctx); err != nil {
		return err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.leased, claim.DeliveryID)
	r.completed = append(r.completed, claim.DeliveryID)
	return nil
}

func (r *queueRepository) RecoverExpired(context.Context) (int64, error) { return 0, nil }
func (r *queueRepository) Cleanup(context.Context) error                 { return nil }

func (r *queueRepository) leases() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.leased)
}

type plainProtector struct{}

func (plainProtector) Protect(_ string, value []byte) ([]byte, error)   { return value, nil }
func (plainProtector) Unprotect(_ string, value []byte) ([]byte, error) { return value, nil }

// receivers answers "healthy" after 100 ms and never answers "hanging", which ends at the client's 10 s timeout.
type receivers struct {
	mu           sync.Mutex
	active, most int
	healthy      []time.Time
}

func (r *receivers) Deliver(ctx context.Context, request DeliveryRequest) (DeliveryResponse, error) {
	r.mu.Lock()
	r.active++
	r.most = max(r.most, r.active)
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		r.active--
		r.mu.Unlock()
	}()
	answer := 100 * time.Millisecond
	if request.URL == "hanging" {
		answer = 10 * time.Second
	}
	select {
	case <-ctx.Done():
		return DeliveryResponse{}, DeliveryError{Code: "network_failed", Retryable: true}
	case <-time.After(answer):
	}
	if request.URL == "hanging" {
		return DeliveryResponse{}, DeliveryError{Code: "timeout", Retryable: true}
	}
	r.mu.Lock()
	r.healthy = append(r.healthy, time.Now())
	r.mu.Unlock()
	return DeliveryResponse{Status: 204}, nil
}

func newQueue() *queueRepository { return &queueRepository{leased: map[utilities.ID]Claim{}} }

func mustNewID(t *testing.T) utilities.ID {
	t.Helper()
	id, err := utilities.NewID()
	if err != nil {
		t.Fatal(err)
	}
	return id
}

// startDispatcher runs a dispatcher and returns a function that stops it and waits for Run to return.
func startDispatcher(t *testing.T, repository *queueRepository, client DeliverySender) (stop func()) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { done <- NewDispatcher(repository, plainProtector{}, client, "test", nil).Run(ctx) }()
	return func() {
		cancel()
		if err := <-done; err != nil && !errors.Is(err, context.Canceled) {
			t.Errorf("Run: %v", err)
		}
	}
}

func TestHealthyEndpointDrainsAtItsCap(t *testing.T) {
	for name, hanging := range map[string]int{
		"alone":                       0,
		"beside 1 hanging endpoint":   1,
		"beside 20 hanging endpoints": 20,
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				repository, client := newQueue(), &receivers{}
				for range hanging {
					repository.add(t, "hanging", 100)
				}
				repository.add(t, "healthy", 100)
				startedAt := time.Now()
				stop := startDispatcher(t, repository, client)
				time.Sleep(5 * time.Second)
				synctest.Wait()
				// 100 deliveries, 4 at a time, 100 ms each.
				if len(client.healthy) != 100 || client.healthy[99].Sub(startedAt) > 3*time.Second {
					t.Errorf("healthy endpoint received %d of 100 in 5 s, want all of them within 3 s", len(client.healthy))
				}
				stop()
			})
		})
	}
}

func TestDispatcherBoundsDeliveriesAndWritesInFlight(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		repository, client := newQueue(), &receivers{}
		repository.writeTime = 5 * time.Millisecond
		for range 100 {
			repository.add(t, "hanging", 10)
		}
		stop := startDispatcher(t, repository, client)
		time.Sleep(15 * time.Second)
		stop()
		if client.most != DefaultDispatchSlots {
			t.Errorf("most deliveries in flight = %d, want %d", client.most, DefaultDispatchSlots)
		}
		if repository.mostWrites != DefaultDeliveryWrites {
			t.Errorf("most writes at once = %d, want %d", repository.mostWrites, DefaultDeliveryWrites)
		}
	})
}

func TestIdleDispatcherClaimsOnlyOnThePoll(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		repository := newQueue()
		stop := startDispatcher(t, repository, &receivers{})
		time.Sleep(time.Minute + 500*time.Millisecond)
		stop()
		// One at the start, one a second, and one after each of the two health reports.
		if repository.claims > 63 {
			t.Errorf("an idle minute made %d claims, want at most 63", repository.claims)
		}
	})
}

func TestShutdownFinishesDeliveriesInFlight(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		repository, client := newQueue(), &receivers{}
		repository.add(t, "healthy", 100)
		stop := startDispatcher(t, repository, client)
		time.Sleep(50 * time.Millisecond)
		startedAt := time.Now()
		stop()
		if took := time.Since(startedAt); took > 100*time.Millisecond {
			t.Errorf("shutdown took %v, want no longer than the deliveries in flight", took)
		}
		if len(client.healthy) != len(repository.completed) || repository.leases() != 0 {
			t.Errorf("receiver answered %d deliveries, %d were recorded and %d kept a lease", len(client.healthy), len(repository.completed), repository.leases())
		}
		if repository.claimedAfterCanceling || len(repository.queued) == 0 {
			t.Error("the dispatcher went on claiming after it was told to stop")
		}
	})
}

func TestShutdownLeavesAHangingDeliveryToLeaseRecovery(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		repository := newQueue()
		repository.add(t, "hanging", 1)
		delivery := repository.queued[0].DeliveryID
		stop := startDispatcher(t, repository, &receivers{})
		time.Sleep(time.Second)
		startedAt := time.Now()
		stop()
		if took := time.Since(startedAt); took != DefaultShutdownGrace {
			t.Errorf("shutdown took %v, want %v", took, DefaultShutdownGrace)
		}
		if repository.leases() != 1 || slices.Contains(repository.completed, delivery) {
			t.Error("the delivery that never got an answer was recorded instead of left leased")
		}
	})
}
