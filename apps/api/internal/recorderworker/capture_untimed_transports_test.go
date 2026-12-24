package recorderworker

import (
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

// The API is of an earlier release and its answers take 80 ms more. On either transport the recording misses little
// before a mute and at its end, and has nothing from after the mute, although the client goes on sending.
func TestAnUntimedAPICostsLittleSoundOnEitherTransport(t *testing.T) {
	const trip, lostAtMost = 80 * time.Millisecond, 600 * time.Millisecond
	silentTrackCall(t, "bob-microphone", func(t *testing.T, rig *tapTimingRig, alice, bob captureplane.PulledCaptureTrack, start func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
		rig.attempt.config.PlanWait = captureplan.WakeFallback
		rig.plans.untimed.Store(true)
		rig.plans.patient.Store(true)
		rig.plans.slow.Store(int64(trip))
		rig.plan(captureplan.StopStateRunning, alice, bob)
		rig.run()
		aliceSends, bobSends := start(alice), start(bob)
		time.Sleep(captureplan.WakeFallback + 2*time.Second)

		muted := time.Now()
		rig.plan(captureplan.StopStateRunning, bob)
		time.Sleep(time.Second)
		aliceSends.end()
		stopped := time.Now().Add(500 * time.Millisecond) // finish stops the recording then
		time.AfterFunc(500*time.Millisecond, bobSends.end)
		stored := rig.finish(bob)

		for track, ended := range map[captureplane.PulledCaptureTrack]time.Time{alice: muted, bob: stopped} {
			name := track.TrackReference.String()
			packets := stored[name]
			if len(packets) == 0 {
				t.Fatalf("the recording has nothing of %s", name)
			}
			for i, packet := range packets {
				if packet.sequence != packets[0].sequence+uint64(i) {
					t.Fatalf("%s: packet %d is missing", name, packets[0].sequence+uint64(i))
				}
			}
			lost := ended.Sub(packets[len(packets)-1].sent)
			t.Logf("%s: the last %v are missing", name, lost.Round(time.Millisecond))
			if lost > lostAtMost || lost < -2*tapTestPacketInterval {
				t.Errorf("%s: the recording ends %v before the change, want 0 to %v", name, lost, lostAtMost)
			}
		}
	})
}
