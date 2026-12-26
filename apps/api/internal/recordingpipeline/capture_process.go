package recordingpipeline

import (
	"context"
	"errors"
	"log/slog"

	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// ErrNoCaptureProcess says the worker keeps no process registration. Only the one beside a call's node does.
var ErrNoCaptureProcess = errors.New("worker has no capture process registration")

// CaptureProcessInput asks that a recorder process becomes the one its worker works through. Number is the process number
// it read before, zero at its first request.
type CaptureProcessInput struct {
	WorkerID  utilities.ID
	ProcessID utilities.ID
	Number    int64
}

// CaptureProcess answers it. A process that is not Registered read an outdated number: it asks again with this one.
type CaptureProcess struct {
	Number     int64
	Registered bool
	// EndedCaptures counts the captures the process before it left behind.
	EndedCaptures int
}

// LeaseRecovery ends the leases of workers that no longer hold them.
type LeaseRecovery interface {
	RegisterCaptureProcess(ctx context.Context, input CaptureProcessInput) (CaptureProcess, error)
	RecoverExpired(ctx context.Context) ([]Job, error)
}

// RegisterCaptureProcess makes a recorder process the only one of its worker. The caller holds the lock of its host, so
// the process before it is dead, and its captures go to their next attempt now instead of when their leases run out.
func (s Service) RegisterCaptureProcess(ctx context.Context, input CaptureProcessInput) (CaptureProcess, error) {
	if input.WorkerID.IsZero() || input.ProcessID.IsZero() || input.Number < 0 {
		return CaptureProcess{}, ErrInvalidOwner
	}
	process, err := s.repository.RegisterCaptureProcess(ctx, input)
	if err != nil || !process.Registered {
		return process, err
	}
	slog.InfoContext(ctx, "recorder process registered", "event", "recorder_process.accepted", "worker", input.WorkerID.String(),
		"process", input.ProcessID.String(), "process_number", process.Number, "ended_captures", process.EndedCaptures)
	// The leases have ended whether or not this works. Maintenance repeats it within a minute, so a fault in any other
	// Recording's recovery cannot keep a recorder from starting.
	if _, err := s.repository.RecoverExpired(ctx); err != nil {
		slog.ErrorContext(ctx, "recording pipeline maintenance failed", "event", "recording.pipeline_maintenance.failed", "operation", "recover_jobs", "error", err)
	}
	return process, nil
}
