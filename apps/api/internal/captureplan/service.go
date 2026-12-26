package captureplan

import (
	"context"
	"errors"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// Repository is the persistence boundary for desired-state plan snapshots.
// Reconcile must return ErrNoChange when no plan revision is newer than the
// requested cursor and must not hold a transaction while the caller waits.
type Repository interface {
	Reconcile(context.Context, WaitInput) (Plan, error)
	// Held returns the plan of the revision the worker has.
	Held(context.Context, WaitInput) (Plan, error)
	// EndedAgo returns how long ago each removed track of held stopped being allowed. stopped says the capture was asked
	// to stop, which ends every track. A track that nothing in the database explains is left out.
	EndedAgo(ctx context.Context, held Plan, removed []TrackSnapshot, stopped bool) (map[PublicationReference]time.Duration, error)
}

// WorkerLease carries the lease fence that remains valid for the wait.
type WorkerLease struct {
	Owner     string
	Token     string
	ExpiresAt time.Time
}

// WaitInput is the complete worker authority fence plus the revision cursor
// from which the worker wants a newer plan.
type WaitInput struct {
	PlanHandle        PlanHandle
	TenantID          utilities.ID
	SpaceID           utilities.ID
	EpisodeID         utilities.ID
	RecordingID       utilities.ID
	JobID             utilities.ID
	AttemptCount      int
	FencingGeneration int64
	CaptureEpoch      captureplane.CaptureEpoch
	EnvelopeDigest    []byte
	LeaseOwner        string
	LeaseToken        string
	LeaseExpiresAt    time.Time
	AfterRevision     captureplane.PlanRevision
	MaxWait           time.Duration
}

// NewWaitInput builds the flat transport-facing form from an authority and a
// lease. It copies the digest so callers can safely reuse their request bytes.
func NewWaitInput(authority PlanAuthority, lease WorkerLease, afterRevision captureplane.PlanRevision, maxWait time.Duration) WaitInput {
	return WaitInput{
		PlanHandle: authority.PlanHandle, TenantID: authority.TenantID, SpaceID: authority.SpaceID,
		EpisodeID: authority.EpisodeID, RecordingID: authority.RecordingID, JobID: authority.JobID,
		AttemptCount: authority.AttemptCount, FencingGeneration: authority.FencingGeneration,
		CaptureEpoch: authority.CaptureEpoch, EnvelopeDigest: append([]byte(nil), authority.EnvelopeDigest...),
		LeaseOwner: lease.Owner, LeaseToken: lease.Token, LeaseExpiresAt: lease.ExpiresAt,
		AfterRevision: afterRevision, MaxWait: maxWait,
	}
}

func (input WaitInput) Authority() PlanAuthority {
	return PlanAuthority{
		PlanHandle: input.PlanHandle, TenantID: input.TenantID, SpaceID: input.SpaceID,
		EpisodeID: input.EpisodeID, RecordingID: input.RecordingID, JobID: input.JobID,
		AttemptCount: input.AttemptCount, FencingGeneration: input.FencingGeneration,
		CaptureEpoch: input.CaptureEpoch, EnvelopeDigest: append([]byte(nil), input.EnvelopeDigest...),
	}
}

func (input WaitInput) Lease() WorkerLease {
	return WorkerLease{Owner: input.LeaseOwner, Token: input.LeaseToken, ExpiresAt: input.LeaseExpiresAt}
}

func (input WaitInput) Validate(now time.Time) error {
	if err := validateAuthority(input.Authority()); err != nil {
		return errors.Join(ErrInvalidWaitInput, err)
	}
	if input.MaxWait < MinimumWait || input.MaxWait > MaximumWait {
		return errors.Join(ErrInvalidWaitInput, errors.New("max wait is outside the bounded wait range"))
	}
	if !validOpaque(input.LeaseOwner, MaximumLeaseOwner) || !validOpaque(input.LeaseToken, MaximumLeaseToken) {
		return errors.Join(ErrInvalidWaitInput, errors.New("lease owner and token are required"))
	}
	if input.LeaseExpiresAt.IsZero() {
		return errors.Join(ErrInvalidWaitInput, errors.New("lease expiry is required"))
	}
	if !now.Before(input.LeaseExpiresAt) {
		return ErrLeaseExpired
	}
	return nil
}

// Wake carries commit notifications for the rows a capture plan is built from. Subscribe returns a channel that
// receives after a change to any of the keys (an Episode or Recording ID) commits, and a func that ends the
// subscription. Listening reports whether every commit is being delivered right now. A Wake also signals every
// subscriber whenever Listening changes, so a waiter never sleeps through a lost connection.
type Wake interface {
	Subscribe(keys ...utilities.ID) (<-chan struct{}, func())
	Listening() bool
}

// WakeFallback bounds how long a waiter trusts the Wake before it reconciles anyway, so a writer that sends no
// notification still converges. A question that waits longer than this reads the database a second time.
const WakeFallback = 3 * time.Second

// Service validates worker authority and waits against a Repository for a newer plan. It contains no database
// transaction or provider state.
type Service struct {
	repository Repository
	wake       Wake
	now        utilities.Clock
	poll       time.Duration
	fallback   time.Duration
}

// NewService waits on wake when it is listening and otherwise polls every DefaultPollInterval. A nil wake always polls.
func NewService(repository Repository, wake Wake) Service {
	return Service{repository: repository, wake: wake, now: time.Now, poll: DefaultPollInterval, fallback: WakeFallback}
}

// Wait first performs a reconcile and returns a newer plan immediately. On ErrNoChange it reconciles again when the
// Wake reports a change (or every poll interval while it is not listening) until MaxWait, the lease expires, or the
// context ends. It subscribes before the first reconcile, so a commit that lands between a read and the wait still
// wakes it. A wait that runs to its deadline while the Wake listened and saw nothing returns ErrWaitTimeout without a
// last reconcile: nothing the plan reads has changed, and the worker's next wait reconciles first anyway. So
// ErrWaitTimeout tells the worker that the plan it holds still stood when the API took up its request, and nothing later.
func (s Service) Wait(ctx context.Context, input WaitInput) (Change, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if s.repository == nil {
		return Change{}, ErrRepositoryUnavailable
	}
	now := s.nowUTC()
	if err := input.Validate(now); err != nil {
		return Change{}, err
	}
	deadline := now.Add(input.MaxWait)
	if input.LeaseExpiresAt.Before(deadline) {
		deadline = input.LeaseExpiresAt
	}
	var woken <-chan struct{}
	if s.wake != nil {
		subscription, unsubscribe := s.wake.Subscribe(input.EpisodeID, input.RecordingID)
		defer unsubscribe()
		woken = subscription
	}

	for {
		if err := ctx.Err(); err != nil {
			return Change{}, err
		}
		change, outdated, err := s.read(ctx, input, now)
		if outdated {
			// Once only: a track may have no record at all, and then stays out of Ended.
			change, _, err = s.read(ctx, input, now)
		}
		if !errors.Is(err, ErrNoChange) {
			return change, err
		}
		if err := s.sleep(ctx, input.LeaseExpiresAt, deadline, woken); err != nil {
			return Change{}, err
		}
	}
}

// sleep returns nil when the wait should reconcile again: the Wake fired, the fallback or poll interval passed, or
// the Wake is not listening. It returns ErrLeaseExpired or ErrWaitTimeout when the wait is over.
func (s Service) sleep(ctx context.Context, leaseExpiresAt, deadline time.Time, woken <-chan struct{}) error {
	for {
		now := s.nowUTC()
		if !now.Before(leaseExpiresAt) {
			return ErrLeaseExpired
		}
		if !now.Before(deadline) {
			return ErrWaitTimeout
		}
		listening := woken != nil && s.wake.Listening()
		interval := s.poll
		if listening {
			interval = s.fallback
		}
		remaining := deadline.Sub(now)
		woke, err := waitOrWake(ctx, woken, min(interval, remaining))
		if err != nil || woke || !listening || interval < remaining {
			return err
		}
	}
}

func (s Service) reconcile(ctx context.Context, input WaitInput) (Plan, error) {
	plan, err := s.repository.Reconcile(ctx, input)
	if err != nil {
		return Plan{}, err
	}
	if err := plan.Validate(); err != nil {
		return Plan{}, err
	}
	if !planMatchesWaitInput(plan, input) {
		return Plan{}, ErrPlanAuthorityMismatch
	}
	if plan.Revision() <= input.AfterRevision {
		return Plan{}, ErrStalePlan
	}
	return plan, nil
}

func (s Service) nowUTC() time.Time {
	now := s.now()
	if now.IsZero() {
		now = time.Now()
	}
	return now.UTC()
}

func planMatchesWaitInput(plan Plan, input WaitInput) bool {
	authority := plan.Authority()
	if authority.PlanHandle != input.PlanHandle || authority.TenantID != input.TenantID || authority.SpaceID != input.SpaceID || authority.EpisodeID != input.EpisodeID || authority.RecordingID != input.RecordingID || authority.JobID != input.JobID || authority.AttemptCount != input.AttemptCount || authority.FencingGeneration != input.FencingGeneration || authority.CaptureEpoch != input.CaptureEpoch {
		return false
	}
	return bytesEqual(authority.EnvelopeDigest, input.EnvelopeDigest)
}

func bytesEqual(left, right []byte) bool {
	if len(left) != len(right) {
		return false
	}
	for i := range left {
		if left[i] != right[i] {
			return false
		}
	}
	return true
}

// waitOrWake reports whether woken fired before duration passed. A nil woken only sleeps.
func waitOrWake(ctx context.Context, woken <-chan struct{}, duration time.Duration) (bool, error) {
	timer := time.NewTimer(duration)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false, ctx.Err()
	case <-woken:
		return true, nil
	case <-timer.C:
		return false, nil
	}
}
