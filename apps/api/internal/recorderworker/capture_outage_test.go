package recorderworker

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/capturesignaling"
	"github.com/q9labs/chalk/apps/api/internal/recordercapture"
	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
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

// restartingStorage refuses the first call of each kind, as an API that restarts under the capture does.
type restartingStorage struct {
	*captureTestStorage
	refused map[string]bool
}

func (s *restartingStorage) refuse(call string) error {
	if s.refused[call] {
		return nil
	}
	s.refused[call] = true
	return TransportError{Err: errors.New("connection refused")}
}

func (s *restartingStorage) AccessKey(ctx context.Context, input CaptureKeyRequest) (CaptureDataKey, error) {
	if err := s.refuse("key"); err != nil {
		return CaptureDataKey{}, err
	}
	return s.captureTestStorage.AccessKey(ctx, input)
}

func (s *restartingStorage) Reserve(ctx context.Context, input BundleReserveRequest) (BundleReservation, error) {
	if err := s.refuse("reserve"); err != nil {
		return BundleReservation{}, err
	}
	return s.captureTestStorage.Reserve(ctx, input)
}

func (s *restartingStorage) Finalize(ctx context.Context, input CaptureBundleFinalize) (CaptureBundleUpload, error) {
	if err := s.refuse("finalize"); err != nil {
		return CaptureBundleUpload{}, err
	}
	return s.captureTestStorage.Finalize(ctx, input)
}

func (s *restartingStorage) Commit(ctx context.Context, input CaptureBundleCommit) error {
	if err := s.refuse("commit"); err != nil {
		return err
	}
	return s.captureTestStorage.Commit(ctx, input)
}

func TestBundlesAreSavedThroughAnAPIRestart(t *testing.T) {
	origin := time.UnixMilli(1000).UTC()
	writer, saved := newCaptureTestWriter(t, origin)
	storage := &restartingStorage{captureTestStorage: saved, refused: map[string]bool{}}
	writer.attempt.keys, writer.attempt.bundles = storage, storage
	track := &captureTestTrack{capture: captureplane.PulledCaptureTrack{CaptureTrack: captureplane.CaptureTrack{TrackReference: "audio", OwnerReference: "owner", Kind: captureplane.TrackKindAudio, RequestedLayer: captureplane.TrackLayerAuto}, MID: "0"}, codec: "opus"}
	activateCaptureTestTrack(writer, track, origin, 2)
	packet := &rtp.Packet{Header: rtp.Header{SequenceNumber: 1}, Payload: []byte{1}}
	if err := writer.addPacket(context.Background(), track, packet, origin); err != nil {
		t.Fatalf("an API restart ended the capture before its first packet: %v", err)
	}
	if err := writer.closeCurrentBundle(context.Background(), recordingbundle.CloseReasonExplicit); err != nil {
		t.Fatalf("an API restart ended the capture while it saved a bundle: %v", err)
	}
	if len(storage.refused) != 4 || saved.commits != 1 || saved.uploads != 1 {
		t.Fatalf("refused=%v commits=%d uploads=%d, want all four calls refused once and the bundle saved once", storage.refused, saved.commits, saved.uploads)
	}
}

func TestAFaultThatOutlastsARenewedLeaseEndsTheWait(t *testing.T) {
	attempt := outageAttempt(&outagePlans{}, 2*outageRetry)
	ctx, cancel := context.WithTimeout(context.Background(), 10*outageRetry)
	defer cancel()
	err := attempt.throughOutage(ctx, func() error {
		// The heartbeat still reaches the API, so only this request is failing.
		attempt.mu.Lock()
		attempt.lease.ExpiresAt = time.Now().UTC().Add(2 * outageRetry)
		attempt.mu.Unlock()
		return HTTPError{Status: 502, Retryable: true}
	})
	if !errors.Is(err, ErrControlPlaneRetryable) {
		t.Fatalf("the wait ended with %v; want the request's own failure within one lease", err)
	}
}
