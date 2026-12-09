package mediaplane

import (
	"errors"
	"fmt"
	"time"
)

// ErrCapacityWait marks a refusal while the window controller adds room: the call should wait and ask again.
var ErrCapacityWait = errors.New("no Chalk SFU node has room yet, and more is starting")

// CapacityWaitError is a placement refusal that a call should wait out. It is the refusal it wraps, so it still
// records the class's demand and maps like any refusal where a caller does not know to wait, and it also matches
// ErrCapacityWait.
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
