package httpapi

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/recorderfleet"
)

// recorderFleetPoolHeartbeat is how often an unchanged pool projection is logged again, so the log shows the controller
// was alive and what it saw even while nothing changed.
const recorderFleetPoolHeartbeat = 10 * time.Minute

// recorderFleetPoolHistory logs each change of a role's pool projection, and the projection again every heartbeat while
// it holds. recording_pool_health keeps only the latest row, so this log line is the pool's history: it shows whether the
// controller saw demand and how much capacity it reported when work later waits unclaimed.
type recorderFleetPoolHistory struct {
	RecorderFleetControllerService
	logger *slog.Logger
	now    func() time.Time

	mu   sync.Mutex
	last map[recorderfleet.PoolKey]recorderFleetPoolEntry
}

type recorderFleetPoolEntry struct {
	admissionOpen bool
	readyCapacity int
	reason        string
	loggedAt      time.Time
}

func newRecorderFleetPoolHistory(service RecorderFleetControllerService, logger *slog.Logger) *recorderFleetPoolHistory {
	return &recorderFleetPoolHistory{RecorderFleetControllerService: service, logger: logger, now: time.Now, last: map[recorderfleet.PoolKey]recorderFleetPoolEntry{}}
}

func (h *recorderFleetPoolHistory) PublishPool(ctx context.Context, projection recorderfleet.PoolProjection) error {
	if err := h.RecorderFleetControllerService.PublishPool(ctx, projection); err != nil {
		return err
	}
	now := h.now()
	entry := recorderFleetPoolEntry{admissionOpen: projection.AdmissionOpen, readyCapacity: projection.ReadyCapacity, reason: projection.Reason, loggedAt: now}
	h.mu.Lock()
	previous, seen := h.last[projection.Key]
	changed := !seen || previous.admissionOpen != entry.admissionOpen || previous.readyCapacity != entry.readyCapacity || previous.reason != entry.reason
	if !changed && now.Sub(previous.loggedAt) < recorderFleetPoolHeartbeat {
		h.mu.Unlock()
		return nil
	}
	h.last[projection.Key] = entry
	h.mu.Unlock()
	h.logger.InfoContext(ctx, "recorder fleet pool",
		"event", "recorder_fleet.pool",
		"role", string(projection.Key.Role),
		"admission_open", projection.AdmissionOpen,
		"ready_capacity", projection.ReadyCapacity,
		"reason", projection.Reason,
		"changed", changed,
		"observed_at", projection.ObservedAt.UTC().Format(time.RFC3339),
	)
	return nil
}
