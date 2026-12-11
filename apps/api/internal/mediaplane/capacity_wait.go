package mediaplane

import (
	"errors"
	"fmt"
	"time"
)

// ErrCapacityWait marks a refusal for room the call should wait out and then ask again: a placement while the
// window controller adds room, or a join the Episode's node refused while it is full.
var ErrCapacityWait = errors.New("no Chalk SFU room for this call yet")

// CapacityWaitError is a refusal for room that a call should wait out. It is the refusal it wraps, so a placement
// refusal still records the call's demand, a node's refusal keeps its status and reason for the request log, and
// either maps like any refusal where a caller does not know to wait. It also matches ErrCapacityWait.
type CapacityWaitError struct {
	// RetryAfter is how long the call should wait before it asks again.
	RetryAfter time.Duration
	Err        error
}

func (e *CapacityWaitError) Error() string        { return e.Err.Error() }
func (e *CapacityWaitError) Unwrap() error        { return e.Err }
func (e *CapacityWaitError) Is(target error) bool { return target == ErrCapacityWait }

// Refusal is the error for a placement that found no room: ErrPlacementRefused naming its reason, and a
// CapacityWaitError when the call should wait for room that is starting.
func (placement Placement) Refusal() error {
	refused := fmt.Errorf("%w: %w: %w: %s", ErrPlaneUnavailable, ErrProviderRateLimited, ErrPlacementRefused, placement.Reason)
	if placement.Reason == PlacementCapacityWait {
		return &CapacityWaitError{RetryAfter: placement.Wait, Err: refused}
	}
	return refused
}
