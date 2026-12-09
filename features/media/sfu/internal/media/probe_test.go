package media

import (
	"testing"
	"time"
)

// lossWindowOf builds one loss window of acks, every fifth packet lost, sent 5 ms apart from at.
// probe tags them as sent during that probe cluster, or 0.
func lossWindowOf(at int64, probe uint32) []packetAck {
	acks := make([]packetAck, lossWindow)
	for index := range acks {
		sent := at + int64(index)*int64(5*time.Millisecond)
		acks[index] = packetAck{sent: sent, arrival: sent + int64(20*time.Millisecond), size: 1000, received: index%5 != 0, probe: probe}
	}
	return acks
}

func cleanWindowOf(at int64) []packetAck {
	acks := lossWindowOf(at, 0)
	for index := range acks {
		acks[index].received = true
	}
	return acks
}

// Heavy loss that ends lets the next probe go at once, so a tile paused by the loss returns in
// seconds. A probe that overflows a thin link's queue causes heavy loss of its own, and that loss
// ending must not clear the backoff: on a 300 kbps link it let the node probe back to back and
// pad the link at twice its rate, so the voice queued with the padding was lost.
func TestOnlyThePathsOwnLossEndingClearsTheProbeBackoff(t *testing.T) {
	second := int64(time.Second)
	for _, run := range []struct {
		name  string
		probe uint32
		ended bool
	}{
		{"loss on the path", 0, true},
		{"loss a probe caused", 7, false},
	} {
		estimator := newBandwidthEstimator()
		estimator.onFeedback(lossWindowOf(second, run.probe), second)
		estimator.onFeedback(cleanWindowOf(2*second), 2*second)
		if ended := estimator.lossEnded(); ended != run.ended {
			t.Errorf("%s: loss ended %v; want %v", run.name, ended, run.ended)
		}
	}
}

// The first probe asks for all the allocator needs, so a path with room proves it at once. Once a probe
// has failed, the next climbs at most probeStep over the estimate: on a thin link a probe at the
// allocator's full ask overflows the queue and the voice in it, every backoff.
func TestAProbeClimbsAStepAtATimeAfterAFailure(t *testing.T) {
	for _, run := range []struct {
		name   string
		failed bool
	}{{"first", false}, {"after a failure", true}} {
		transport := newTransport(&delayHistogram{}, 128<<10, nil)
		transport.probeStreams = []*egressBinding{{}}
		if run.failed {
			transport.backoff = 2 * probeBackoffMin
		}
		now := int64(time.Minute)
		transport.mu.Lock()
		estimate := max(transport.estimator.current(), transport.estimator.proven(now))
		transport.mu.Unlock()
		if !transport.probe(10*estimate, now) {
			t.Fatalf("%s: the probe did not start", run.name)
		}
		want := 10 * estimate
		if run.failed {
			want = probeStep * estimate
		}
		transport.mu.Lock()
		if transport.probeTarget != want {
			t.Errorf("%s: a probe asked for %.0f bits/s aimed at %.0f; want %.0f (estimate %.0f)", run.name, 10*estimate, transport.probeTarget, want, estimate)
		}
		transport.mu.Unlock()
		transport.close()
	}
}
