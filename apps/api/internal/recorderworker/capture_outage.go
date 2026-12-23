package recorderworker

import (
	"context"
	"errors"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

// An active capture rides through an API restart on its lease. DefaultCaptureLease is 90 s and the heartbeat renews it
// every 10 s, retrying until the lease would run out, so the worker tolerates an outage of at least 80 s. Packet
// authorization (below) and the readiness refresh wait the outage out the same way. The cost is that a capture worker
// that dies outright is replaced up to 90 s later instead of 30 s, because recovery waits for its lease to expire.

// outageRetry spaces the requests an attempt repeats while the API is unreachable.
const outageRetry = 500 * time.Millisecond

// outageLimit bounds how long one request is repeated, and how long a stopped capture waits to save what it holds. The
// API is usually back within seconds, and a fault that lasts this long is worth a new attempt. A piece's place in the
// recording expires after 30 minutes, so its save still has time to finish after this wait.
const outageLimit = 10 * time.Minute

// throughOutage sends a capture's request to the API. When the API is unreachable or fails, as during a deploy that
// restarts it, the request repeats instead of ending the attempt. Every request that keeps a capture running goes through
// here, because one that does not ends the capture at the first refused connection. It gives up once the lease has run
// out, which the heartbeat prevents while the API answers it, or after outageLimit. Waiting this long is safe because it
// holds up neither media nor a stop: pieces are saved in the captureWriteQueue, received media waits in the captureHold,
// and a plan that stops the capture ends the loop's wait for packet authority. The request reads the lease itself each time,
// since the heartbeat renews it meanwhile, and must be safe to repeat: the API may have applied it before the connection
// broke. Track signaling stays outside, because the coordinator holds the lock that a renewal needs while it waits for
// the API.
func (a *PionCaptureAttempt) throughOutage(ctx context.Context, request func() error) error {
	var giveUp time.Time
	for {
		err := request()
		if err == nil || !errors.Is(err, ErrControlPlaneRetryable) || errors.Is(err, ErrControlPlaneFenced) || errors.Is(err, ErrControlPlaneTerminal) {
			return err
		}
		// A stop or the recording's deadline cancelled the wait. That, not the outage, is why the attempt ends, so the
		// cancellation goes back alone and the attempt finishes as the stop it is.
		if ctx.Err() != nil {
			return ctx.Err()
		}
		now := a.config.Now().UTC()
		if giveUp.IsZero() {
			giveUp = now.Add(outageLimit)
		}
		if next := now.Add(outageRetry); !next.Before(giveUp) || !next.Before(a.currentLease().ExpiresAt) {
			return err
		}
		timer := time.NewTimer(outageRetry)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		}
	}
}

// errStopWaiting ends a wait for packet authority because the plan that stops the capture has already arrived.
var errStopWaiting = errors.New("the capture's stop is waiting")

// waitForPlan asks the API for a plan newer than afterRevision; zero asks for the current one. Packets that need the plan
// wait unwritten in the captureHold through an outage, and are checked against the plan the API returns once it is back,
// so no packet is written on a plan older than itself.
func (a *PionCaptureAttempt) waitForPlan(ctx context.Context, afterRevision captureplane.PlanRevision, wait time.Duration) (plan captureplan.Plan, err error) {
	err = a.throughOutage(ctx, func() error {
		lease := a.currentLease()
		authority := captureplan.PlanAuthority{
			PlanHandle: a.authority.PlanHandle, TenantID: a.authority.TenantID, SpaceID: a.authority.SpaceID,
			EpisodeID: a.authority.EpisodeID, RecordingID: a.authority.RecordingID, JobID: a.authority.JobID,
			AttemptCount: a.authority.AttemptCount, FencingGeneration: a.authority.FencingGeneration,
			CaptureEpoch: a.authority.CaptureEpoch, EnvelopeDigest: a.authority.EnvelopeDigest,
		}
		var err error
		plan, err = a.plans.WaitForPlan(ctx, captureplan.NewWaitInput(authority, captureplan.WorkerLease{Owner: lease.Owner, Token: lease.Token, ExpiresAt: lease.ExpiresAt}, afterRevision, wait))
		if afterRevision == 0 && errors.Is(err, ErrControlPlaneRetryable) && a.stopSeen.Load() {
			return errStopWaiting
		}
		return err
	})
	return plan, err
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

// flushContext bounds the writing of a closing capture's last media. A capture that ended as planned waits for the API as
// long as any save does, because what it holds exists nowhere else. One that failed or was interrupted keeps to the close
// timeout, so that the next attempt starts soon.
func (a *PionCaptureAttempt) flushContext(ctx context.Context, reason recordingbundle.CloseReason) (context.Context, context.CancelFunc) {
	if reason == recordingbundle.CloseReasonExplicit {
		return context.WithTimeout(ctx, a.config.CloseTimeout)
	}
	flushCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), outageLimit)
	go func() {
		select {
		case <-a.interrupted:
			timer := time.AfterFunc(a.config.CloseTimeout, cancel)
			<-flushCtx.Done()
			timer.Stop()
		case <-flushCtx.Done():
		}
	}()
	return flushCtx, cancel
}
