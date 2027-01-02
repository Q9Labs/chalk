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

// Refusal is the error for a placement that found no room: ErrPlacementRefused naming its reason and, through
// RefusedRegion, the region nearest the caller (placement.Region), and a CapacityWaitError when the call should wait
// for room that is starting.
func (placement Placement) Refusal() error {
	var refused error = fmt.Errorf("%w: %w: %w: %s", ErrPlaneUnavailable, ErrProviderRateLimited, ErrPlacementRefused, placement.Reason)
	if placement.Region != "" {
		refused = &regionalRefusal{region: placement.Region, err: refused}
	}
	if placement.Reason == PlacementCapacityWait {
		return &CapacityWaitError{RetryAfter: placement.Wait, Err: refused}
	}
	return refused
}

// regionalRefusal is a placement refusal that names the region nearest the caller, for the window controller to open
// room in. It is the refusal it wraps.
type regionalRefusal struct {
	region string
	err    error
}

func (e *regionalRefusal) Error() string { return e.err.Error() }
func (e *regionalRefusal) Unwrap() error { return e.err }

// RefusedRegion is the region nearest the caller that a placement refusal named, empty when it named none.
func RefusedRegion(err error) string {
	var refusal *regionalRefusal
	if errors.As(err, &refusal) {
		return refusal.region
	}
	return ""
}
