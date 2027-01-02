// Package jobqueue holds the rules our database job queues share: how long a worker may hold a job, how long a
// failed job waits before its next attempt, and when to stop trying.
//
// Each queue keeps its own table, status words and SQL. A queue asks Decide what to do with a failed attempt,
// then writes the answer in its own words. The SQL sweeps for workers that vanished still compare the attempt
// with the limit themselves, because they settle many rows in one statement.
package jobqueue

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"time"
)

// MaxLease is the longest a worker may hold a job without renewing it.
const MaxLease = 15 * time.Minute

const maxOwnerLength = 128

// Lease is a worker's time-limited hold on a job. Renewing it means writing a new ExpiresAt.
type Lease struct {
	Owner    string
	Duration time.Duration
}

func (l Lease) Valid() bool {
	return l.Owner != "" && len(l.Owner) <= maxOwnerLength && l.Duration > 0 && l.Duration <= MaxLease
}

func (l Lease) ExpiresAt(now time.Time) time.Time { return now.Add(l.Duration) }

// NewToken returns the secret that proves a worker holds a lease. Store HashToken of it, never the token.
func NewToken() (string, error) {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(raw[:]), nil
}

func HashToken(token string) []byte {
	sum := sha256.Sum256([]byte(token))
	return sum[:]
}

// Backoff is a queue's wait between attempts: First after the first failure, then double each time, up to Max.
type Backoff struct {
	First time.Duration
	Max   time.Duration
}

// After returns the wait that follows a failed attempt. Attempts count from 1.
func (b Backoff) After(attempt int) time.Duration {
	wait := b.First
	for ; attempt > 1 && wait < b.Max; attempt-- {
		wait *= 2
	}
	return min(wait, b.Max)
}

// Failure is one failed attempt at a job.
type Failure struct {
	Attempt int
	Limit   int
	// Permanent means another attempt cannot help.
	Permanent bool
	// RetryAt is when the worker asked to try again. Leave it zero to use the queue's backoff.
	RetryAt time.Time
}

// Decision says whether a failed job is finished. RetryAt is always set, because some queues store it either way.
type Decision struct {
	GiveUp  bool
	RetryAt time.Time
}

func (b Backoff) Decide(now time.Time, failure Failure) Decision {
	retryAt := failure.RetryAt
	if retryAt.IsZero() {
		retryAt = now.Add(b.After(failure.Attempt))
	}
	return Decision{GiveUp: failure.Permanent || failure.Attempt >= failure.Limit, RetryAt: retryAt}
}
