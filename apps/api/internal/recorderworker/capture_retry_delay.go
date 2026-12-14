package recorderworker

import "time"

// captureRetryDelay spaces a failed capture's next attempt: 5 s after the first, 15 s after the second, then the
// configured delay (30 s by default). A colocated worker retries on the node that already holds the call, so its first
// retry costs the recording seconds, not the half minute an outage-length spacing would; later failures still spread
// the job's attempts over minutes, so a provider outage cannot spend them all at once.
func captureRetryDelay(longest time.Duration, attempt int) time.Duration {
	delay := 5 * time.Second
	for range max(attempt-1, 0) {
		if delay >= longest {
			break
		}
		delay *= 3
	}
	return min(delay, longest)
}
