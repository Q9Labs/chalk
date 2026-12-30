package recordingpipeline

import (
	"context"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// HeldCaptureSlot is a Capture job leased by a worker, which therefore holds
// one slot of the Capture pool until it completes, fails or its lease is recovered.
type HeldCaptureSlot struct {
	JobID          utilities.ID
	TenantID       utilities.ID
	RecordingID    utilities.ID
	EpisodeID      utilities.ID
	ClaimedAt      time.Time
	LeaseExpiresAt time.Time
}

// CaptureCapacity is every Capture slot open for claims: the recorder pool's and those beside the Chalk SFU nodes.
// ObservedAt is nil when nothing has reported.
type CaptureCapacity struct {
	SlotsTotal int
	ObservedAt *time.Time
}

// CapturePool is a Tenant's view of the shared Capture pool. Slots held for
// other Tenants are counted only, so no identifier crosses a Tenant boundary.
type CapturePool struct {
	SlotsTotal         int
	SlotsUsed          int
	ObservedAt         *time.Time
	Held               []HeldCaptureSlot
	HeldByOtherTenants int
}

// maximumHeldCaptureSlots bounds the readout. A Capture pool is a handful of
// slots, so a larger count means the readout is no longer the problem.
const maximumHeldCaptureSlots = 100

// GetCapturePool reports how many Capture slots exist and which of them the
// Tenant's own jobs hold. A pool that never reported health has zero slots.
func (s Service) GetCapturePool(ctx context.Context, tenantID utilities.ID) (CapturePool, error) {
	if tenantID.IsZero() {
		return CapturePool{}, ErrInvalidTenantID
	}
	capacity, err := s.repository.GetCaptureCapacity(ctx)
	if err != nil {
		return CapturePool{}, err
	}
	pool := CapturePool{SlotsTotal: capacity.SlotsTotal, ObservedAt: capacity.ObservedAt, Held: []HeldCaptureSlot{}}
	held, err := s.repository.ListHeldCaptureSlots(ctx, maximumHeldCaptureSlots)
	if err != nil {
		return CapturePool{}, err
	}
	pool.SlotsUsed = len(held)
	for _, slot := range held {
		if slot.TenantID == tenantID {
			pool.Held = append(pool.Held, slot)
		} else {
			pool.HeldByOtherTenants++
		}
	}
	return pool, nil
}
