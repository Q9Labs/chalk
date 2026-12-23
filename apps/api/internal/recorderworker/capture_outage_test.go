package recorderworker

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/capturesignaling"
	"github.com/q9labs/chalk/apps/api/internal/recordercapture"
)

// outagePlans fails every plan request while the API is down, then answers.
type outagePlans struct {
	mu     sync.Mutex
	down   int
	err    error
	tokens []string
}

func (p *outagePlans) WaitForPlan(_ context.Context, input captureplan.WaitInput) (captureplan.Plan, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.tokens = append(p.tokens, input.LeaseToken)
	if len(p.tokens) <= p.down {
		return captureplan.Plan{}, p.err
	}
	return captureplan.Plan{}, nil
}

func outageAttempt(plans *outagePlans, leaseFor time.Duration) *PionCaptureAttempt {
	return &PionCaptureAttempt{
		plans:  plans,
		lease:  capturesignaling.WorkerLease{Owner: "worker", Token: "first", ExpiresAt: time.Now().UTC().Add(leaseFor)},
		config: CaptureAttemptConfig{Now: time.Now},
	}
}

func TestPacketAuthorizationWaitsOutAnAPIRestartOnTheRenewedLease(t *testing.T) {
	plans := &outagePlans{down: 2, err: TransportError{Err: errors.New("connection refused")}}
	attempt := outageAttempt(plans, time.Minute)
	go func() {
		// The daemon's heartbeat renews the lease while the API is away.
		time.Sleep(outageRetry / 2)
		attempt.mu.Lock()
		attempt.lease.Token = "renewed"
		attempt.mu.Unlock()
	}()
	if _, err := attempt.waitForPlan(context.Background(), 0, captureplan.MinimumWait); err != nil {
		t.Fatalf("an API restart inside the lease ended packet authorization: %v", err)
	}
	if len(plans.tokens) != 3 || plans.tokens[2] != "renewed" {
		t.Fatalf("plan requests used leases %v; want three, the last on the renewed lease", plans.tokens)
	}
}

func TestPacketAuthorizationGivesUpBeforeTheLeaseRunsOut(t *testing.T) {
	plans := &outagePlans{down: 1 << 30, err: TransportError{Err: errors.New("connection refused")}}
	attempt := outageAttempt(plans, outageRetry+outageRetry/2)
	_, err := attempt.waitForPlan(context.Background(), 0, captureplan.MinimumWait)
	if !errors.Is(err, ErrControlPlaneRetryable) {
		t.Fatalf("err = %v; want the outage once the lease would run out", err)
	}
	if len(plans.tokens) != 2 {
		t.Fatalf("plan requests = %d; want the first and one retry before the lease runs out", len(plans.tokens))
	}
}

func TestPacketAuthorizationNeverRetriesAFencedOrTerminalAnswer(t *testing.T) {
	for _, answer := range []error{
		HTTPError{Status: 409, Retryable: true, Fenced: true},
		HTTPError{Status: 410, Retryable: true, Terminal: true},
		HTTPError{Status: 400},
	} {
		plans := &outagePlans{down: 1 << 30, err: answer}
		if _, err := outageAttempt(plans, time.Minute).waitForPlan(context.Background(), 0, captureplan.MinimumWait); !errors.Is(err, answer) || len(plans.tokens) != 1 {
			t.Fatalf("%v: err = %v after %d requests; want it at once", answer, err, len(plans.tokens))
		}
	}
}

// rootCause follows one causal chain, as finishByCause does to tell a normal stop from a failure.
func rootCause(err error) error {
	for errors.Unwrap(err) != nil {
		err = errors.Unwrap(err)
	}
	return err
}

func TestADeadlineDuringAnOutageEndsPacketAuthorizationAsAStop(t *testing.T) {
	outage := TransportError{Err: errors.New("connection refused")}
	t.Run("during the retry delay", func(t *testing.T) {
		ctx, cancel := context.WithCancelCause(context.Background())
		plans := &outagePlans{down: 1 << 30, err: outage}
		time.AfterFunc(outageRetry/2, func() { cancel(recordercapture.ErrDeadlineExpired) })
		_, err := outageAttempt(plans, time.Minute).packetAuthority(ctx)
		if rootCause(err) != context.Canceled {
			t.Fatalf("err = %v; want the cancellation alone, so the deadline finishes the capture as a stop", err)
		}
	})
	t.Run("during the request", func(t *testing.T) {
		ctx, cancel := context.WithCancelCause(context.Background())
		plans := &cancellingPlans{cancel: func() { cancel(recordercapture.ErrDeadlineExpired) }, err: TransportError{Err: context.Canceled}}
		_, err := (&PionCaptureAttempt{plans: plans, lease: capturesignaling.WorkerLease{ExpiresAt: time.Now().Add(time.Minute)}, config: CaptureAttemptConfig{Now: time.Now}}).packetAuthority(ctx)
		if rootCause(err) != context.Canceled {
			t.Fatalf("err = %v; want the cancellation alone", err)
		}
	})
	t.Run("a fenced answer stays fenced", func(t *testing.T) {
		ctx, cancel := context.WithCancelCause(context.Background())
		fenced := HTTPError{Status: 409, Retryable: true, Fenced: true}
		plans := &cancellingPlans{cancel: func() { cancel(recordercapture.ErrDeadlineExpired) }, err: fenced}
		_, err := (&PionCaptureAttempt{plans: plans, lease: capturesignaling.WorkerLease{ExpiresAt: time.Now().Add(time.Minute)}, config: CaptureAttemptConfig{Now: time.Now}}).packetAuthority(ctx)
		if !errors.Is(err, ErrControlPlaneFenced) {
			t.Fatalf("err = %v; want the fenced answer", err)
		}
	})
}

// cancellingPlans cancels the attempt while its plan request is in flight.
type cancellingPlans struct {
	cancel func()
	err    error
}

func (p *cancellingPlans) WaitForPlan(context.Context, captureplan.WaitInput) (captureplan.Plan, error) {
	p.cancel()
	return captureplan.Plan{}, p.err
}

// readinessOutageControl fails the refreshes in failing, by call number, and answers every other report.
type readinessOutageControl struct {
	mu      sync.Mutex
	calls   int
	failing map[int]error
	onCall  func(int)
}

func (c *readinessOutageControl) ReportReadiness(_ context.Context, readiness WorkerReadiness) (WorkerReadinessReceipt, error) {
	c.mu.Lock()
	c.calls++
	call := c.calls
	err := c.failing[call]
	onCall := c.onCall
	c.mu.Unlock()
	if onCall != nil {
		onCall(call)
	}
	if err != nil {
		return WorkerReadinessReceipt{}, err
	}
	return WorkerReadinessReceipt{WorkerReadiness: readiness}, nil
}

type outageDaemon struct {
	once    sync.Once
	drained chan struct{}
}

func (d *outageDaemon) Run(ctx context.Context) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-d.drained:
		return ErrWorkerDraining
	}
}

func (d *outageDaemon) Drain() { d.once.Do(func() { close(d.drained) }) }

func runReadinessThroughOutage(t *testing.T, failing map[int]error, stopAt int) (error, bool) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	daemon := &outageDaemon{drained: make(chan struct{})}
	drainedBeforeStop := false
	control := &readinessOutageControl{failing: failing}
	control.onCall = func(call int) {
		if call == stopAt {
			select {
			case <-daemon.drained:
				drainedBeforeStop = true
			default:
			}
			cancel()
		}
	}
	reporter, err := NewReadinessReporter(control)
	if err != nil {
		t.Fatal(err)
	}
	reporter.after = func(time.Duration) <-chan time.Time {
		fired := make(chan time.Time, 1)
		fired <- time.Now()
		return fired
	}
	result := make(chan error, 1)
	go func() { result <- reporter.Run(ctx, daemon) }()
	select {
	case err := <-result:
		return err, drainedBeforeStop
	case <-time.After(10 * time.Second):
		t.Fatal("the readiness reporter did not return")
		return nil, false
	}
}

// leaseOfRefreshes is how many refreshes one capture lease spans: an outage that short must not stop the worker.
const leaseOfRefreshes = int(DefaultCaptureLease / ReadinessRefreshInterval)

func TestReadinessKeepsTheWorkerRunningThroughAnAPIRestart(t *testing.T) {
	outage := map[int]error{}
	// Call 1 opens admission; the next leaseOfRefreshes refreshes fail as the API restarts.
	for call := 2; call <= leaseOfRefreshes+1; call++ {
		outage[call] = TransportError{Err: errors.New("connection refused")}
	}
	err, drained := runReadinessThroughOutage(t, outage, leaseOfRefreshes+3)
	if drained {
		t.Fatal("the worker drained during an outage shorter than a capture lease")
	}
	if errors.Is(err, ErrReadinessFailure) {
		t.Fatalf("the reporter failed during an outage shorter than a capture lease: %v", err)
	}
}

func TestReadinessStopsTheWorkerOnceAnOutageOutlastsTheLease(t *testing.T) {
	outage := map[int]error{}
	for call := 2; call <= leaseOfRefreshes+2; call++ {
		outage[call] = TransportError{Err: errors.New("connection refused")}
	}
	if err, _ := runReadinessThroughOutage(t, outage, 1<<30); !errors.Is(err, ErrReadinessFailure) {
		t.Fatalf("err = %v; want a readiness failure after %d failed refreshes", err, leaseOfRefreshes+1)
	}
}

func TestReadinessStopsTheWorkerOnARejectedRefresh(t *testing.T) {
	if err, _ := runReadinessThroughOutage(t, map[int]error{2: HTTPError{Status: 400}}, 1<<30); !errors.Is(err, ErrReadinessFailure) {
		t.Fatalf("err = %v; want a readiness failure on the first rejected refresh", err)
	}
}

func TestPlanPollingWaitsOutAnAPIRestart(t *testing.T) {
	plans := &outagePlans{down: 2, err: TransportError{Err: errors.New("connection refused")}}
	ctx, cancel := context.WithCancel(context.Background())
	events := make(chan capturePlanEvent)
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		outageAttempt(plans, time.Minute).planLoop(ctx, events, 0)
	}()
	event := <-events
	cancel()
	<-stopped
	if event.err != nil {
		t.Fatalf("an API restart inside the lease ended the capture: %v", event.err)
	}
}

func TestAFaultThatOutlastsTheOutageLimitEndsTheWait(t *testing.T) {
	attempt := outageAttempt(&outagePlans{}, time.Hour) // the heartbeat still reaches the API, so only this request is failing
	clock := time.Now()
	attempt.config.Now = func() time.Time { clock = clock.Add(outageLimit / 2); return clock }
	requests := 0
	err := attempt.throughOutage(t.Context(), func() error {
		requests++
		return HTTPError{Status: 502, Retryable: true}
	})
	if !errors.Is(err, ErrControlPlaneRetryable) || requests != 3 {
		t.Fatalf("the wait ended with %v after %d requests; want the request's own failure after three", err, requests)
	}
}

func TestAStopEndsTheWaitForPacketAuthority(t *testing.T) {
	attempt := outageAttempt(&outagePlans{down: 1 << 30, err: HTTPError{Status: 500, Retryable: true}}, time.Hour)
	time.AfterFunc(outageRetry/2, func() { attempt.stopSeen.Store(true) })
	if err := attempt.consumeQueuedPackets(t.Context(), nil, captureRuntimeEvent{}, nil, nil); err != nil {
		t.Fatalf("err = %v; want the packets dropped and the loop free to take the stop", err)
	}
}
