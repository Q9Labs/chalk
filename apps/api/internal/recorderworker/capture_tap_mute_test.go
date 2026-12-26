package recorderworker

import (
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
)

// tapMuteLength is short because no clock outlives a mute: the plan drops the
// microphone and the recorder starts a new one from the arrival after it.
const tapMuteLength = 2 * time.Second

// A mute takes the microphone out of the plan and stops the browser's RTP
// clock. Sound after it plays at the moment it was spoken.
func TestTapPlacesSoundAfterAMute(t *testing.T) {
	t.Parallel()
	rig, alice, aliceSends := startTapTimingCall(t)
	bob := tapTimingTrack(t, "1", "bob-microphone")
	rig.plan(captureplan.StopStateRunning, alice, bob)
	rig.awaitStart(bob)
	bobSends := rig.announce(bob).start()
	time.Sleep(time.Second)
	bobSends.end()
	muted := time.Now()
	time.Sleep(200 * time.Millisecond)
	rig.plan(captureplan.StopStateRunning, alice)
	time.Sleep(tapMuteLength)

	rig.plan(captureplan.StopStateRunning, alice, bob)
	rig.awaitStart(bob)
	bobSends.announce()
	bobSends.frozen = time.Since(muted)
	bobSends.resume()
	time.Sleep(time.Second)
	aliceSends.end()
	bobSends.end()
	rig.check(rig.finish(alice, bob), alice, bob)
}

// The worker is replaced while everybody is muted, so it starts with nothing to
// record. The first to unmute has been muted for three minutes.
func TestTapPlacesAnUnmuteAfterARestartDuringTheMute(t *testing.T) {
	t.Parallel()
	rig := startTapTimingRig(t, CaptureAttemptConfig{})
	readyAt := time.Now().UTC().Add(-4 * time.Minute)
	rig.attempt.authority.CaptureReadyAt = &readyAt
	rig.attempt.ready = true
	rig.plan(captureplan.StopStateRunning)
	rig.run()
	time.Sleep(time.Second)

	alice := tapTimingTrack(t, "0", "alice-microphone")
	rig.plan(captureplan.StopStateRunning, alice)
	rig.awaitStart(alice)
	aliceSends := rig.announce(alice)
	aliceSends.startedAt, aliceSends.frozen = readyAt, 3*time.Minute
	aliceSends.resume()
	time.Sleep(time.Second)
	aliceSends.end()
	rig.check(rig.finish(alice), alice)
}

// Alice is the only one recorded. She mutes and unmutes while the recorder waits
// for the joiner's camera, so it never sees the plan between the two.
func TestTapHearsAnUnmuteThatComesWhileItWaitsForACamera(t *testing.T) {
	t.Parallel()
	rig, alice, aliceSends := startTapTimingCall(t)
	camera := tapTimingTrack(t, "1", "bob-camera")
	aliceSends.end()
	muted := time.Now()
	time.Sleep(200 * time.Millisecond)
	rig.plan(captureplan.StopStateRunning, camera)
	rig.awaitStart(camera)
	time.Sleep(500 * time.Millisecond)

	rig.plan(captureplan.StopStateRunning, alice, camera)
	rig.awaitStart(alice)
	aliceSends.announce()
	aliceSends.frozen = time.Since(muted)
	aliceSends.resume()
	time.Sleep(time.Second)
	cameraSends := rig.announce(camera).start()
	time.Sleep(time.Second)
	aliceSends.end()
	cameraSends.end()
	rig.check(rig.finish(alice, camera), alice, camera)
}
