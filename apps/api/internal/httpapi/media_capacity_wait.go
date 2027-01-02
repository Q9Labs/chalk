package httpapi

import (
	"errors"
	"math"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

// roomAPIError answers a join or an Episode refused for room. A full call is 409 episode.participant_limit_reached, which
// no client retries. A call whose room is starting, from any route that starts an Episode, is 503 media.capacity_wait with
// the wait, rounded up to whole seconds, as Retry-After.
func roomAPIError(err error) (APIError, bool) {
	if errors.Is(err, mediaplane.ErrEpisodeFull) {
		return apiErrorEpisodeParticipantLimitReached, true
	}
	var wait *mediaplane.CapacityWaitError
	if !errors.As(err, &wait) {
		return APIError{}, false
	}
	apiErr := apiErrorMediaCapacityWait
	apiErr.RetryAfter = max(1, int(math.Ceil(wait.RetryAfter.Seconds())))
	return apiErr, true
}
