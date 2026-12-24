package postgres

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

const testRenew, testSilence = 100 * time.Millisecond, 2 * time.Second

// hostLeases empties the lease and returns a maker of hosts that share it. The row is one per database, so these tests
// do not run in parallel.
func hostLeases(t *testing.T) (context.Context, func(string) HostLease) {
	t.Helper()
	ctx, pool := capacityWaitPool(t)
	clear := func() {
		if _, err := pool.Exec(context.Background(), "update host_lease set holder = ''"); err != nil {
			t.Fatal(err)
		}
	}
	clear()
	t.Cleanup(clear)
	return ctx, func(name string) HostLease {
		return HostLease{Pool: pool, Holder: name, StartID: newTestID(t).String(), Renew: testRenew, Silence: testSilence}
	}
}

// holding claims the lease and renews it until the test ends. It returns how Hold ended.
func holding(ctx context.Context, t *testing.T, lease HostLease) <-chan error {
	t.Helper()
	if err := lease.Claim(ctx); err != nil {
		t.Fatalf("%s could not claim: %v", lease.Holder, err)
	}
	ended := make(chan error, 1)
	go func() { ended <- lease.Hold(ctx) }()
	return ended
}

// A late release on one host while the other serves: the second host is refused, and the first keeps its lease.
func TestASecondHostIsRefusedWhileTheFirstIsAlive(t *testing.T) {
	ctx, host := hostLeases(t)
	aws, droplet := host("aws"), host("droplet")
	lost := holding(ctx, t, aws)

	for range 2 {
		started := time.Now()
		if err := droplet.Claim(ctx); !errors.Is(err, ErrHostLeaseHeld) {
			t.Fatalf("second host claim = %v, want refused", err)
		}
		if waited := time.Since(started); waited >= testSilence {
			t.Fatalf("a live holder was noticed only after %v", waited)
		}
	}
	select {
	case err := <-lost:
		t.Fatalf("the refused host disturbed the holder: %v", err)
	case <-time.After(3 * testRenew):
	}
}

// Failover after the holder died without a word: the other host takes over, but not before the silence.
func TestAHostTakesOverOnceTheHolderFallsSilent(t *testing.T) {
	ctx, host := hostLeases(t)
	if err := host("droplet").Claim(ctx); err != nil {
		t.Fatal(err)
	}
	started := time.Now()
	if err := host("aws").Claim(ctx); err != nil {
		t.Fatalf("failover claim: %v", err)
	}
	if waited := time.Since(started); waited < testSilence {
		t.Fatalf("took over after %v, before the holder was silent for %v", waited, testSilence)
	}
}

// The host that fell silent was only cut off. Once it can reach the database again it learns it must stop, and its late
// release does not free the lease of the host that took over.
func TestAHostThatWasTakenOverStopsAndCannotReleaseTheNewHolder(t *testing.T) {
	ctx, host := hostLeases(t)
	droplet, aws := host("droplet"), host("aws")
	if err := droplet.Claim(ctx); err != nil {
		t.Fatal(err)
	}
	if err := aws.Claim(ctx); err != nil {
		t.Fatal(err)
	}
	if err := droplet.Hold(ctx); !errors.Is(err, ErrHostLeaseLost) {
		t.Fatalf("hold after takeover = %v, want lost", err)
	}
	if err := droplet.Release(ctx); err != nil {
		t.Fatal(err)
	}
	if held, err := aws.write(ctx, `update host_lease set beat = beat + 1 where holder = $1 and start_id = $2`); err != nil || !held {
		t.Fatalf("new holder still holds = %v, %v", held, err)
	}
}

// A planned move and a restart of the same host both start at once.
func TestAReleasedLeaseAndTheHoldersOwnLeaseAreClaimedAtOnce(t *testing.T) {
	ctx, host := hostLeases(t)
	droplet, aws := host("droplet"), host("aws")
	for _, step := range []struct {
		name  string
		lease HostLease
		after func() error
	}{
		{"first start", droplet, nil},
		{"restart after a crash", droplet, nil},
		{"planned move", aws, func() error { return droplet.Release(ctx) }},
	} {
		if step.after != nil {
			if err := step.after(); err != nil {
				t.Fatal(err)
			}
		}
		started := time.Now()
		if err := step.lease.Claim(ctx); err != nil {
			t.Fatalf("%s: %v", step.name, err)
		}
		if waited := time.Since(started); waited >= testSilence {
			t.Fatalf("%s waited %v", step.name, waited)
		}
	}
}

// Two hosts cloned from one image share an identity. The second start is let in at once, so the first must stop.
func TestANewerStartWithTheSameIdentityEndsTheOlderOne(t *testing.T) {
	ctx, host := hostLeases(t)
	lost := holding(ctx, t, host("clone"))
	if err := host("clone").Claim(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-lost:
		if !errors.Is(err, ErrHostLeaseLost) {
			t.Fatalf("older start ended with %v, want lost", err)
		}
	case <-time.After(testSilence):
		t.Fatal("two hosts with one identity both kept the lease")
	}
}

// Two hosts that wait out the same dead holder: exactly one wins.
func TestOnlyOneOfTwoWaitingHostsTakesOver(t *testing.T) {
	ctx, host := hostLeases(t)
	if err := host("gone").Claim(ctx); err != nil {
		t.Fatal(err)
	}
	results := make(chan error, 2)
	for _, name := range []string{"aws", "droplet"} {
		go func() { results <- host(name).Claim(ctx) }()
	}
	won, refused := 0, 0
	for range 2 {
		switch err := <-results; {
		case err == nil:
			won++
		case errors.Is(err, ErrHostLeaseHeld):
			refused++
		default:
			t.Fatal(err)
		}
	}
	if won != 1 || refused != 1 {
		t.Fatalf("won %d, refused %d", won, refused)
	}
}

// An outage of the database is not the holder's silence: a host that cannot read the lease keeps waiting.
func TestAHostThatCannotReachTheDatabaseNeverTakesTheLease(t *testing.T) {
	_, host := hostLeases(t)
	lease := host("aws")
	unreachable, err := pgxpool.New(t.Context(), "postgres://nobody@127.0.0.1:1/none?connect_timeout=1")
	if err != nil {
		t.Fatal(err)
	}
	defer unreachable.Close()
	lease.Pool = unreachable
	ctx, cancel := context.WithTimeout(t.Context(), 2*testSilence)
	defer cancel()
	if err := lease.Claim(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("claim without a database = %v, want it to keep waiting", err)
	}
}
