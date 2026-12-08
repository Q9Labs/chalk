package recorderworker

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/recorderprotocol"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
	"github.com/q9labs/chalk/apps/api/internal/workerresources"
)

const (
	SerialWorkerReadyCapacity  = 1
	ReadinessRefreshInterval   = 10 * time.Second
	ReadinessRequestTimeout    = 5 * time.Second
	ReadinessShutdownGrace     = 22 * time.Second
	readinessOutageRefreshes   = int(DefaultCaptureLease / ReadinessRefreshInterval)
	ReadinessReasonReady       = "worker_ready"
	ReadinessReasonDraining    = "worker_draining"
	maximumReadinessReasonSize = 256
)

var (
	ErrInvalidWorkerReadiness = errors.New("invalid recorder worker readiness")
	ErrReadinessFailure       = errors.New("recorder worker readiness lifecycle failed")
	ErrReadinessStopped       = errors.New("recorder worker readiness lifecycle stopped")
	ErrWorkerDraining         = errors.New("recorder worker is draining")
)

// WorkerReadiness describes total process capacity, not a claim-time idle counter.
// The daemon bounds claims and the fleet controller accounts for active leases.
type WorkerReadiness struct {
	AdmissionOpen bool
	ReadyCapacity int
	Reason        string
	Resources     *workerresources.Sample
}

type WorkerReadinessReceipt struct {
	Role workeridentity.Role
	WorkerReadiness
	ObservedAt time.Time
	UpdatedAt  time.Time
}

// ReportReadiness publishes through the same mTLS control-plane client used by
// worker claims. The worker omits its wall clock; the API returns the database
// receipt time that becomes authoritative for claim liveness.
func (c *ControlPlaneClient) ReportReadiness(ctx context.Context, readiness WorkerReadiness) (WorkerReadinessReceipt, error) {
	if err := validateWorkerReadiness(readiness); err != nil {
		return WorkerReadinessReceipt{}, err
	}
	body, status, err := c.do(ctx, http.MethodPost, recorderprotocol.RoutePoolHealth.Path(), poolHealthRequest(readiness), ControlPlaneResponseLimit)
	if err != nil && status == http.StatusBadRequest && readiness.Resources != nil {
		// Older control planes reject unknown JSON fields rather than ignoring them.
		readiness.Resources = nil
		body, _, err = c.do(ctx, http.MethodPost, recorderprotocol.RoutePoolHealth.Path(), poolHealthRequest(readiness), ControlPlaneResponseLimit)
	}
	if err != nil {
		return WorkerReadinessReceipt{}, err
	}
	var response recorderprotocol.PoolHealthResponse
	if err := decodeBoundedJSON(body, &response, ControlPlaneResponseLimit); err != nil {
		return WorkerReadinessReceipt{}, ProtocolError{Err: err}
	}
	role := workeridentity.Role(response.Role)
	if role != workeridentity.RoleCapture && role != workeridentity.RoleRender || response.Reason != readiness.Reason ||
		response.AdmissionOpen && (!readiness.AdmissionOpen || response.ReadyCapacity != readiness.ReadyCapacity) ||
		!response.AdmissionOpen && response.ReadyCapacity != 0 {
		return WorkerReadinessReceipt{}, ProtocolError{Err: protocolCheck("readiness response mismatch")}
	}
	observedAt, err := time.Parse(time.RFC3339Nano, response.ObservedAt)
	if err != nil || observedAt.IsZero() {
		return WorkerReadinessReceipt{}, ProtocolError{Err: protocolCheck("readiness response observation time")}
	}
	updatedAt, err := time.Parse(time.RFC3339Nano, response.UpdatedAt)
	if err != nil || updatedAt.IsZero() {
		return WorkerReadinessReceipt{}, ProtocolError{Err: protocolCheck("readiness response update time")}
	}
	return WorkerReadinessReceipt{
		Role: role,
		WorkerReadiness: WorkerReadiness{
			AdmissionOpen: response.AdmissionOpen, ReadyCapacity: response.ReadyCapacity, Reason: response.Reason,
		},
		ObservedAt: observedAt, UpdatedAt: updatedAt,
	}, nil
}

func validateWorkerReadiness(readiness WorkerReadiness) error {
	if readiness.Reason == "" || strings.TrimSpace(readiness.Reason) != readiness.Reason || len(readiness.Reason) > maximumReadinessReasonSize ||
		readiness.AdmissionOpen && readiness.ReadyCapacity <= 0 ||
		!readiness.AdmissionOpen && readiness.ReadyCapacity != 0 ||
		readiness.Resources != nil && !readiness.Resources.Valid(time.Now().UTC()) {
		return ErrInvalidWorkerReadiness
	}
	return nil
}

type ReadinessControl interface {
	ReportReadiness(context.Context, WorkerReadiness) (WorkerReadinessReceipt, error)
}

type DrainableWorkerDaemon interface {
	Run(context.Context) error
	Drain()
}

// ReadinessReporter opens admission only after construction-time preflight has
// succeeded, supervises fresh liveness reports while the daemon runs, and
// clears admission with a detached bounded request whenever either exits.
type ReadinessReporter struct {
	control         ReadinessControl
	refreshInterval time.Duration
	requestTimeout  time.Duration
	shutdownGrace   time.Duration
	capacity        int
	after           func(time.Duration) <-chan time.Time
}

func NewReadinessReporter(control ReadinessControl) (*ReadinessReporter, error) {
	if control == nil {
		return nil, ErrInvalidWorkerReadiness
	}
	return &ReadinessReporter{
		control: control, refreshInterval: ReadinessRefreshInterval,
		requestTimeout: ReadinessRequestTimeout, shutdownGrace: ReadinessShutdownGrace, after: time.After,
	}, nil
}

func (r *ReadinessReporter) Run(ctx context.Context, daemon DrainableWorkerDaemon) error {
	if r == nil || r.control == nil || r.after == nil || r.refreshInterval <= 0 || r.requestTimeout <= 0 || r.shutdownGrace < r.requestTimeout || daemon == nil {
		return ErrInvalidWorkerReadiness
	}
	r.capacity = SerialWorkerReadyCapacity
	if capacity, ok := daemon.(interface{ ReadyCapacity() int }); ok {
		r.capacity = capacity.ReadyCapacity()
	}

	receipt, err := r.publish(ctx, r.capacity > 0)
	if err != nil {
		if ctx.Err() != nil {
			return errors.Join(ctx.Err(), r.closeAdmission(ctx))
		}
		return errors.Join(readinessFailure("open recorder worker admission", err), r.closeAdmission(ctx))
	}
	if !receipt.AdmissionOpen {
		return r.closeAdmission(ctx)
	}

	runCtx, cancelRun := context.WithCancel(context.WithoutCancel(ctx))
	defer cancelRun()
	daemonResult := make(chan error, 1)
	go func() {
		daemonResult <- daemon.Run(runCtx)
	}()

	refresh := r.after(r.refreshInterval)
	authorityDraining := false
	failedRefreshes := 0
	for {
		select {
		case daemonErr := <-daemonResult:
			closeErr := r.closeAdmission(ctx)
			if ctx.Err() != nil {
				return errors.Join(ctx.Err(), unexpectedDaemonError(daemonErr, authorityDraining), closeErr)
			}
			if (authorityDraining || errors.Is(daemonErr, ErrWorkerDraining)) && expectedDaemonDrainError(daemonErr) {
				return closeErr
			}
			if daemonErr == nil {
				daemonErr = ErrReadinessStopped
			}
			return errors.Join(readinessFailure("run recorder worker daemon", daemonErr), closeErr)
		case <-ctx.Done():
			return r.shutdown(ctx, daemon, cancelRun, daemonResult, nil)
		case <-refresh:
			if capacity, ok := daemon.(interface{ ReadyCapacity() int }); ok {
				r.capacity = capacity.ReadyCapacity()
			}
			receipt, err := r.publish(ctx, r.capacity > 0)
			// An API restart fails a few refreshes. The worker keeps capturing on its leases meanwhile and
			// stops only once the outage has outlasted a capture lease.
			if err != nil && ctx.Err() == nil && errors.Is(err, ErrControlPlaneRetryable) && failedRefreshes < readinessOutageRefreshes {
				failedRefreshes++
				refresh = r.after(r.refreshInterval)
				continue
			}
			if err != nil {
				var failure error
				if ctx.Err() == nil || !errors.Is(err, ctx.Err()) {
					failure = readinessFailure("refresh recorder worker readiness", err)
				}
				return r.shutdown(ctx, daemon, cancelRun, daemonResult, failure)
			}
			failedRefreshes = 0
			if !receipt.AdmissionOpen {
				if graceful, ok := daemon.(interface{ CloseAdmission() }); ok {
					graceful.CloseAdmission()
				} else {
					daemon.Drain()
				}
				authorityDraining = true
				refresh = nil
				continue
			}
			refresh = r.after(r.refreshInterval)
		}
	}
}

func (r *ReadinessReporter) shutdown(ctx context.Context, daemon DrainableWorkerDaemon, cancelRun context.CancelFunc, daemonResult <-chan error, failure error) error {
	daemon.Drain()
	shutdownExpired := r.after(r.shutdownGrace)
	if failure != nil {
		cancelRun()
	}
	closeErr := r.closeAdmission(ctx)
	// Parent cancellation cannot shorten or restart this shutdown budget.
	select {
	case daemonErr := <-daemonResult:
		return errors.Join(failure, ctx.Err(), unexpectedDaemonError(daemonErr, true), closeErr)
	case <-shutdownExpired:
		cancelRun()
		return errors.Join(failure, ctx.Err(), closeErr)
	}
}

func (r *ReadinessReporter) closeAdmission(ctx context.Context) error {
	_, err := r.publish(context.WithoutCancel(ctx), false)
	if err == nil {
		return nil
	}
	return readinessFailure("close recorder worker admission", err)
}

func readinessFailure(operation string, err error) error {
	return fmt.Errorf("%w: %s: %w", ErrReadinessFailure, operation, err)
}

func unexpectedDaemonError(err error, draining bool) error {
	if err == nil || draining && expectedDaemonDrainError(err) {
		return nil
	}
	return readinessFailure("run recorder worker daemon", err)
}

func expectedDaemonDrainError(err error) bool {
	if err == nil || err == ErrWorkerDraining || err == context.Canceled {
		return true
	}
	if joined, ok := err.(interface{ Unwrap() []error }); ok {
		children := joined.Unwrap()
		if len(children) == 0 {
			return false
		}
		for _, child := range children {
			if !expectedDaemonDrainError(child) {
				return false
			}
		}
		return true
	}
	if wrapped, ok := err.(interface{ Unwrap() error }); ok {
		return expectedDaemonDrainError(wrapped.Unwrap())
	}
	return false
}

func (r *ReadinessReporter) publish(ctx context.Context, ready bool) (WorkerReadinessReceipt, error) {
	requestCtx, cancel := context.WithTimeout(ctx, r.requestTimeout)
	defer cancel()
	readiness := WorkerReadiness{Reason: ReadinessReasonDraining}
	if ready {
		readiness = WorkerReadiness{
			AdmissionOpen: true, ReadyCapacity: r.capacity, Reason: ReadinessReasonReady,
		}
	}
	if sample, err := sampleProcessResources(); err == nil && sample.Valid(time.Now().UTC()) {
		readiness.Resources = &sample
	}
	return r.control.ReportReadiness(requestCtx, readiness)
}

var _ ReadinessControl = (*ControlPlaneClient)(nil)

func poolHealthRequest(readiness WorkerReadiness) recorderprotocol.PoolHealthRequest {
	return recorderprotocol.PoolHealthRequest{AdmissionOpen: readiness.AdmissionOpen, ReadyCapacity: readiness.ReadyCapacity, Reason: readiness.Reason, Resources: readiness.Resources}
}
