package recorderworker

import (
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

// silentTrackWait shortens both waits for a silent track, so a camera that
// starts after three of them is one that starts after the recorder gave up.
const silentTrackWait = time.Second

// silentTrackCall runs a test with a camera that is planned but sends nothing,
// over both transports. start makes a track send.
func silentTrackCall(t *testing.T, call func(t *testing.T, rig *tapTimingRig, alice, camera captureplane.PulledCaptureTrack, start func(captureplane.PulledCaptureTrack) *tapTimingPublication)) {
	alice, camera := tapTimingTrack(t, "0", "alice-microphone"), tapTimingTrack(t, "1", "bob-camera")
	t.Run("webrtc", func(t *testing.T) {
		t.Parallel()
		rig, publications := startWebRTCTimingRig(t, alice, camera)
		rig.attempt.config.InitialPlanWait, rig.attempt.config.LateTrackWait = silentTrackWait, silentTrackWait
		call(t, rig, alice, camera, func(track captureplane.PulledCaptureTrack) *tapTimingPublication {
			if track == alice {
				return publications[0].start()
			}
			return publications[1].start()
		})
	})
	t.Run("tap", func(t *testing.T) {
		t.Parallel()
		rig := startTapTimingRig(t, CaptureAttemptConfig{InitialPlanWait: silentTrackWait, LateTrackWait: silentTrackWait})
		call(t, rig, alice, camera, func(track captureplane.PulledCaptureTrack) *tapTimingPublication {
			rig.awaitStart(track)
			return rig.announce(track).start()
		})
	})
}

// Everybody is muted and the only track in the plan is a camera that sends
// nothing. The attempt goes on, and records the camera whenever it starts and
// the first person who speaks after it.
func TestCaptureOutlastsACameraThatSendsNothing(t *testing.T) {
	silentTrackCall(t, func(t *testing.T, rig *tapTimingRig, alice, camera captureplane.PulledCaptureTrack, start func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
		rig.plan(captureplan.StopStateRunning, camera)
		rig.run()
		time.Sleep(3 * silentTrackWait)
		cameraSends := start(camera)
		time.Sleep(time.Second)
		rig.plan(captureplan.StopStateRunning, alice, camera)
		aliceSends := start(alice)
		time.Sleep(time.Second)
		cameraSends.end()
		aliceSends.end()
		rig.check(rig.finish(alice, camera), alice, camera)
	})
}

// The same camera joins a Recording that already ran, just as its only speaker
// mutes. What was recorded before stays, and the attempt goes on.
func TestCaptureOutlastsASilentCameraThatJoinsWhileEverybodyIsMuted(t *testing.T) {
	silentTrackCall(t, func(t *testing.T, rig *tapTimingRig, alice, camera captureplane.PulledCaptureTrack, start func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
		rig.plan(captureplan.StopStateRunning, alice)
		rig.run()
		aliceSends := start(alice)
		time.Sleep(time.Second)
		aliceSends.end()
		time.Sleep(200 * time.Millisecond)
		rig.plan(captureplan.StopStateRunning, camera)
		time.Sleep(3 * silentTrackWait)
		cameraSends := start(camera)
		time.Sleep(time.Second)
		cameraSends.end()
		rig.check(rig.finish(camera), alice, camera)
	})
}
