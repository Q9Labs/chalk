package tests

import (
	"testing"
	"time"

	"github.com/pion/webrtc/v4"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// audioLoss is the share of the microphone's packets that did not reach the viewer inside [from, to].
func (a *timedArrivals) audioLoss(from, to time.Time) float64 {
	a.mu.Lock()
	defer a.mu.Unlock()
	arrived := 0
	for _, at := range a.times[webrtc.RTPCodecTypeAudio] {
		if !at.Before(from) && !at.After(to) {
			arrived++
		}
	}
	expected := to.Sub(from).Seconds() * micRate
	return max(0, 1-float64(arrived)/expected)
}

// joinThinLink starts a call whose viewer joins over a link already capped at rate behind a 250 ms
// drop-tail queue, as the bad-network harness shapes a steady scenario. It returns when the join began.
func joinThinLink(t *testing.T, rate float64) (*constrainedCall, time.Time) {
	t.Helper()
	svc := startService(t, newAuthority(t, "chalk test CA"))
	svc.grantSources(t, scopeA, scopeB)

	alice := &participant{name: "alice", scope: scopeA, link: newLink(t)}
	alice.peer = newMediaPeer(t, alice.link, true)
	alice.conn = svc.createSession(t, "create-alice", scopeA)
	alice.publish(t, svc, publishing{cameras: 1, chunks: [2]int{1100, 1100}, frameBytes: [3]int{frameBytes(2500), frameBytes(650)}})

	bob := &participant{name: "bob", scope: scopeB, link: newLink(t)}
	bob.link.shape(rate, int(rate/8*0.25), 20*time.Millisecond, 0, 0)
	bob.peer = newMediaPeer(t, bob.link, true)
	bob.conn = svc.createSession(t, "create-bob", scopeB)
	arrivals := timeArrivals(bob.peer)
	joined := time.Now()
	bob.pull(t, svc, []protocol.Track{remote(alice, micName), remote(alice, cameraName)})
	return &constrainedCall{svc: svc, viewer: bob, arrivals: arrivals, samples: watchDelivery(t, svc, bob)}, joined
}

// A thin downlink keeps the voice. Audio shares a drop-tail queue with video and padding, as it does in
// a home router or a cell tower, so a node that sends faster than the link drains overflows the queue
// and the voice is lost with the rest. Neither layer fits these links, so the camera pauses and the node
// probes for room to resume it: those probes must stay near the link's rate. Before they did, the node
// lost 4 to 6% of the voice at 300 kbps, padding the link at twice its rate with probe after probe.
func TestThinLinkKeepsTheVoice(t *testing.T) {
	const window = 20 * time.Second
	for _, link := range []struct {
		name    string
		rate    float64
		maxLoss float64
	}{
		{"300 kbps", 300_000, 0.02},
		{"700 kbps", 700_000, 0.02},
	} {
		t.Run(link.name, func(t *testing.T) {
			call, joined := joinThinLink(t, link.rate)
			eventually(t, "the viewer hears the microphone", 10*time.Second, func() bool {
				return call.arrivals.audioLoss(time.Now().Add(-200*time.Millisecond), time.Now()) < 1
			})
			from := time.Now()
			time.Sleep(window)
			to := time.Now().Add(-time.Second) // the link delay and the queue still hold the last second's packets
			loss := call.arrivals.audioLoss(from, to)
			report := call.report(link.name, from, to)
			t.Logf("%s: audio heard %v after the join, then lost %.1f%%; %v", link.name, from.Sub(joined), loss*100, report)
			if loss > link.maxLoss {
				t.Errorf("%s: %.1f%% of the audio was lost on the thin link; want at most %.0f%%", link.name, loss*100, link.maxLoss*100)
			}
			requireAudioContinuous(t, report)
		})
	}
}
