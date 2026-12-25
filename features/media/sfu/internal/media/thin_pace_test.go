package media

import (
	"testing"
	"time"
)

// A link that has just had to be backed off below thinRate gets its video near the rate it drains, however
// much is queued. Raising the pace to clear the backlog sent a keyframe at several Mbps into the viewer's
// router or tower queue, and the voice waited behind it. A link that never backed off keeps the fast drain.
func TestAThinLinksBacklogLeavesNearTheLinksRate(t *testing.T) {
	now := int64(time.Minute)
	const backlog = 40_000 // bytes, a keyframe at 350 kbps
	for _, run := range []struct {
		name   string
		backed bool
	}{{"backed off", true}, {"never backed off", false}} {
		transport := newTransport(&delayHistogram{}, 128<<10, nil)
		transport.mu.Lock()
		transport.estimator.estimate = 300_000
		if run.backed {
			transport.estimator.lastDecrease.at = now - int64(time.Second)
		}
		transport.queuedBytes = backlog
		transport.setRates(now)
		drain := float64(backlog) * 8 / queueTarget.Seconds()
		if run.backed && transport.pace >= drain {
			t.Errorf("%s: %d queued bytes leave at %.0f bits/s, the whole backlog within %v", run.name, backlog, transport.pace, queueTarget)
		}
		if !run.backed && transport.pace < drain {
			t.Errorf("%s: %d queued bytes leave at %.0f bits/s; want at least %.0f", run.name, backlog, transport.pace, drain)
		}
		transport.queuedBytes = 0
		transport.mu.Unlock()
		transport.close()
	}
}
