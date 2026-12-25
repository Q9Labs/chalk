package recordingpipeline

import (
	"context"
	"time"
)

// ClaimHold is how long a claim that finds no work waits for some before it answers ErrJobNotFound. It stays under the
// 10 seconds the private listener allows for reading a request, after which net/http cancels it.
const ClaimHold = 5 * time.Second

// JobWake carries commit notifications for recording jobs. SubscribeJobs returns a channel that receives after a
// pending job of the kind is written, and a func that ends the subscription. Listening reports whether every commit is
// being delivered right now. A JobWake also signals every subscriber whenever Listening changes.
type JobWake interface {
	SubscribeJobs(JobKind) (<-chan struct{}, func())
	Listening() bool
}

// WithJobWake makes a claim that finds no work wait up to ClaimHold for the wake instead of answering at once. Without
// one, or while it is not listening, an empty claim answers at once and the worker asks again.
func (s Service) WithJobWake(wake JobWake) Service {
	s.jobWake = wake
	return s
}

func (s Service) Claim(ctx context.Context, input ClaimInput) (Job, error) {
	if !claimableKind(input) {
		return Job{}, ErrInvalidJobID
	}
	if input.ClaimRequestID.IsZero() {
		return Job{}, ErrInvalidLease
	}
	if input.LeaseFor <= 0 || input.LeaseToken == "" || input.Owner == "" {
		return Job{}, ErrInvalidLease
	}
	if s.jobWake != nil {
		return s.claimWhenDue(ctx, input)
	}
	return s.repository.Claim(ctx, input)
}

// claimWhenDue asks for the job only when one is due, because an empty claim is a transaction of its own. It subscribes
// before it looks, so a job that commits between the look and the wait still wakes it. A due job this worker may not
// take, such as another node's capture, ends the wait: only time or that job decides when the worker may have it.
func (s Service) claimWhenDue(ctx context.Context, input ClaimInput) (Job, error) {
	woken, unsubscribe := s.jobWake.SubscribeJobs(input.Kind)
	defer unsubscribe()
	hold := time.NewTimer(ClaimHold)
	defer hold.Stop()
	for {
		due, err := s.repository.ClaimDue(ctx, input, ClaimHold)
		if err != nil {
			return Job{}, err
		}
		if due {
			return s.repository.Claim(ctx, input)
		}
		if !s.jobWake.Listening() {
			return Job{}, ErrJobNotFound
		}
		select {
		case <-ctx.Done():
			return Job{}, ctx.Err()
		case <-hold.C:
			return Job{}, ErrJobNotFound
		case <-woken:
		}
	}
}
