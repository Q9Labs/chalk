package httpapi

import (
	"errors"
	"math"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

// capacityWaitAPIError answers a call refused while room for it starts, from any route that starts an Episode:
// 503 media.capacity_wait with the wait, rounded up to whole seconds, as Retry-After.
func capacityWaitAPIError(err error) (APIError, bool) {
	var wait *mediaplane.CapacityWaitError
	if !errors.As(err, &wait) {
		return APIError{}, false
	}
	apiErr := apiErrorMediaCapacityWait
	apiErr.RetryAfter = max(1, int(math.Ceil(wait.RetryAfter.Seconds())))
	return apiErr, true
}
