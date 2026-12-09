package media

import (
	"slices"
	"sync/atomic"
	"testing"
	"time"
)

// nackRun drives one tracker on a simulated clock: packet 2 of a layer is lost at 0, and fire
// runs every millisecond. It returns when each request for the packet went out and when the
// tracker gave up on it, or -1 when it never did.
func nackRun(t *testing.T, rtt, repairedAt time.Duration) (requests []time.Duration, gaveUp time.Duration) {
	t.Helper()
	var clock time.Duration
	gaveUp = -1
	tracker := &nackTracker{
		// A timer that is never read stands in for the real one, so only the simulated clock fires.
		timer:  time.NewTimer(time.Hour),
		rtt:    &atomic.Int64{},
		send:   func([]uint16) { requests = append(requests, clock) },
		gaveUp: func() { gaveUp = clock },
	}
	tracker.rtt.Store(int64(rtt))
	const first = 1 << 16
	tracker.observe(first, 0, 0)
	tracker.observe(first+2, first, 0)
	for clock = 0; clock <= 2*time.Second && gaveUp < 0; clock += time.Millisecond {
		if clock == repairedAt {
			tracker.observe(first+1, first+2, int64(clock))
		}
		tracker.fireAt(int64(clock))
	}
	return requests, gaveUp
}

func atMilliseconds(values ...int) []time.Duration {
	out := make([]time.Duration, len(values))
	for index, value := range values {
		out[index] = time.Duration(value) * time.Millisecond
	}
	return out
}

// A lost packet is asked for until a repair could still come back. A publisher far away answers a
// round trip later, so the node asks once per round trip for three round trips before it falls back
// to a keyframe. Giving up sooner turns every loss on a far link into a keyframe, which a slow
// uplink takes seconds to send.
func TestNackWaitsForTheRoundTripBeforeAKeyframe(t *testing.T) {
	for _, run := range []struct {
		name     string
		rtt      time.Duration
		requests []time.Duration
		gaveUp   time.Duration
	}{
		{"unmeasured", 0, atMilliseconds(5, 65, 125, 185, 245, 305), 365 * time.Millisecond},
		{"near", 20 * time.Millisecond, atMilliseconds(5, 65, 125, 185, 245, 305), 365 * time.Millisecond},
		{"far", 300 * time.Millisecond, atMilliseconds(5, 305, 605), 905 * time.Millisecond},
	} {
		requests, gaveUp := nackRun(t, run.rtt, -1)
		if !slices.Equal(requests, run.requests) || gaveUp != run.gaveUp {
			t.Errorf("%s (rtt %v): asked at %v and gave up at %v; want %v and %v", run.name, run.rtt, requests, gaveUp, run.requests, run.gaveUp)
		}
	}
}

// A repair that arrives ends the requests for the packet, and no keyframe is asked for.
func TestNackStopsOnceTheRepairArrives(t *testing.T) {
	requests, gaveUp := nackRun(t, 300*time.Millisecond, 400*time.Millisecond)
	if want := atMilliseconds(5, 305); !slices.Equal(requests, want) || gaveUp >= 0 {
		t.Errorf("asked at %v and gave up at %v; want %v and never", requests, gaveUp, want)
	}
}
