package recorderworker

import (
	"context"
	"errors"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

// An active capture rides through an API restart on its lease. DefaultCaptureLease is 90 s and the heartbeat renews it
// every 10 s, retrying until the lease would run out, so the worker tolerates an outage of at least 80 s. Packet
// authorization (below) and the readiness refresh wait the outage out the same way. The cost is that a capture worker
// that dies outright is replaced up to 90 s later instead of 30 s, because recovery waits for its lease to expire.

// capturePlanOutageRetry spaces the plan requests an attempt repeats while the API is unreachable.
const capturePlanOutageRetry = 500 * time.Millisecond

// waitForPlanThroughOutage asks the API for a plan newer than afterRevision; zero asks for the current one. When the API
// is unreachable, as during a deploy that restarts it, the attempt keeps asking while its capture lease holds instead of
// ending. Every plan request of an attempt goes through here, because one that does not ends the capture at the first
// refused connection. Packets that need the plan wait unwritten meanwhile (the readers block, so a long outage becomes a
// gap), and are checked against the plan the API returns once it is back, so no packet is written on a plan older than itself.
func (a *PionCaptureAttempt) waitForPlanThroughOutage(ctx context.Context, afterRevision captureplane.PlanRevision, wait time.Duration) (captureplan.Plan, error) {
	for {
		lease := a.currentLease()
		authority := captureplan.PlanAuthority{
			PlanHandle: a.authority.PlanHandle, TenantID: a.authority.TenantID, SpaceID: a.authority.SpaceID,
			EpisodeID: a.authority.EpisodeID, RecordingID: a.authority.RecordingID, JobID: a.authority.JobID,
			AttemptCount: a.authority.AttemptCount, FencingGeneration: a.authority.FencingGeneration,
			CaptureEpoch: a.authority.CaptureEpoch, EnvelopeDigest: a.authority.EnvelopeDigest,
		}
		input := captureplan.NewWaitInput(authority, captureplan.WorkerLease{Owner: lease.Owner, Token: lease.Token, ExpiresAt: lease.ExpiresAt}, afterRevision, wait)
		plan, err := a.plans.WaitForPlan(ctx, input)
		if err == nil || !errors.Is(err, ErrControlPlaneRetryable) || errors.Is(err, ErrControlPlaneFenced) || errors.Is(err, ErrControlPlaneTerminal) {
			return plan, err
		}
		// A stop or the recording's deadline cancelled the wait. That, not the outage, is why the attempt ends, so the
		// cancellation goes back alone and the attempt finishes as the stop it is.
		if ctx.Err() != nil {
			return captureplan.Plan{}, ctx.Err()
		}
		if !a.config.Now().UTC().Add(capturePlanOutageRetry).Before(a.currentLease().ExpiresAt) {
			return plan, err
		}
		timer := time.NewTimer(capturePlanOutageRetry)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return captureplan.Plan{}, ctx.Err()
		}
	}
}

// refreshReadiness republishes the worker's capacity and reports whether admission stays open. An API restart fails a
// few refreshes; the worker keeps capturing on its leases meanwhile, so those count as open until the outage has
// outlasted a capture lease.
func (r *ReadinessReporter) refreshReadiness(ctx context.Context, daemon DrainableWorkerDaemon, failedRefreshes *int) (bool, error) {
	if capacity, ok := daemon.(interface{ ReadyCapacity() int }); ok {
		r.capacity = capacity.ReadyCapacity()
	}
	receipt, err := r.publish(ctx, r.capacity > 0)
	if err != nil && ctx.Err() == nil && errors.Is(err, ErrControlPlaneRetryable) && *failedRefreshes < readinessOutageRefreshes {
		*failedRefreshes++
		return true, nil
	}
	if err != nil {
		return false, err
	}
	*failedRefreshes = 0
	return receipt.AdmissionOpen, nil
}
