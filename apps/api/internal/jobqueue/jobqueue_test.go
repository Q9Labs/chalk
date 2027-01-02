package jobqueue_test

import (
	"bytes"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/jobqueue"
)

func TestBackoffDoublesUntilItsCap(t *testing.T) {
	backoff := jobqueue.Backoff{First: 15 * time.Second, Max: 2 * time.Minute}
	want := []time.Duration{15 * time.Second, 30 * time.Second, time.Minute, 2 * time.Minute, 2 * time.Minute}
	for index, wait := range want {
		if got := backoff.After(index + 1); got != wait {
			t.Errorf("wait after attempt %d = %s, want %s", index+1, got, wait)
		}
	}
	if got := backoff.After(1_000_000); got != backoff.Max {
		t.Errorf("wait after a huge attempt = %s, want the cap", got)
	}
	if got := (jobqueue.Backoff{First: time.Hour, Max: time.Minute}).After(1); got != time.Minute {
		t.Errorf("first wait above the cap = %s, want the cap", got)
	}
}

func TestDecideRetriesUntilTheLimitOrAPermanentFailure(t *testing.T) {
	now := time.Date(2027, 1, 2, 9, 0, 0, 0, time.UTC)
	asked := now.Add(time.Hour)
	backoff := jobqueue.Backoff{First: time.Minute, Max: time.Hour}
	for _, test := range []struct {
		name    string
		failure jobqueue.Failure
		want    jobqueue.Decision
	}{
		{"first failure", jobqueue.Failure{Attempt: 1, Limit: 4}, jobqueue.Decision{RetryAt: now.Add(time.Minute)}},
		{"last retry", jobqueue.Failure{Attempt: 3, Limit: 4}, jobqueue.Decision{RetryAt: now.Add(4 * time.Minute)}},
		{"at the limit", jobqueue.Failure{Attempt: 4, Limit: 4}, jobqueue.Decision{GiveUp: true, RetryAt: now.Add(8 * time.Minute)}},
		{"permanent", jobqueue.Failure{Attempt: 1, Limit: 4, Permanent: true}, jobqueue.Decision{GiveUp: true, RetryAt: now.Add(time.Minute)}},
		{"worker asked for a time", jobqueue.Failure{Attempt: 1, Limit: 4, RetryAt: asked}, jobqueue.Decision{RetryAt: asked}},
		{"asking does not add attempts", jobqueue.Failure{Attempt: 4, Limit: 4, RetryAt: asked}, jobqueue.Decision{GiveUp: true, RetryAt: asked}},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := backoff.Decide(now, test.failure); got != test.want {
				t.Errorf("decision = %+v, want %+v", got, test.want)
			}
		})
	}
}

func TestLeaseNeedsAnOwnerAndABoundedDuration(t *testing.T) {
	for _, test := range []struct {
		name  string
		lease jobqueue.Lease
		valid bool
	}{
		{"longest", jobqueue.Lease{Owner: "worker", Duration: jobqueue.MaxLease}, true},
		{"too long", jobqueue.Lease{Owner: "worker", Duration: jobqueue.MaxLease + 1}, false},
		{"no time", jobqueue.Lease{Owner: "worker"}, false},
		{"negative", jobqueue.Lease{Owner: "worker", Duration: -time.Second}, false},
		{"no owner", jobqueue.Lease{Duration: time.Minute}, false},
		{"long owner", jobqueue.Lease{Owner: strings.Repeat("a", 129), Duration: time.Minute}, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := test.lease.Valid(); got != test.valid {
				t.Errorf("valid = %v, want %v", got, test.valid)
			}
		})
	}
}

func TestEveryLeaseGetsItsOwnToken(t *testing.T) {
	first, err := jobqueue.NewToken()
	if err != nil {
		t.Fatal(err)
	}
	second, err := jobqueue.NewToken()
	if err != nil {
		t.Fatal(err)
	}
	if first == second || bytes.Equal(jobqueue.HashToken(first), jobqueue.HashToken(second)) {
		t.Fatal("two leases share a token")
	}
	if !bytes.Equal(jobqueue.HashToken(first), jobqueue.HashToken(first)) {
		t.Fatal("a token's hash changed")
	}
}
