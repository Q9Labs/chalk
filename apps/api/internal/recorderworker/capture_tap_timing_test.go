package recorderworker

import (
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
)

// A second person joins a Recording that already runs. Their microphone sends
// at once and their camera 3.5 seconds later, and both must play at the moment
// they were spoken and shown.
func TestTapPlacesALateJoinerWhoseCameraFollowsTheMicrophone(t *testing.T) {
	t.Parallel()
	rig := startTapTimingRig(t, CaptureAttemptConfig{})
	alice := tapTimingTrack(t, "0", "alice-microphone")
	bobMicrophone := tapTimingTrack(t, "1", "bob-microphone")
	bobCamera := tapTimingTrack(t, "2", "bob-camera")

	rig.plan(captureplan.StopStateRunning, alice)
	rig.run()
	rig.awaitStart(alice)
	aliceSends := rig.announce(alice).start()
	time.Sleep(500 * time.Millisecond)

	rig.plan(captureplan.StopStateRunning, alice, bobMicrophone, bobCamera)
	rig.awaitStart(bobMicrophone, bobCamera)
	microphoneSends := rig.announce(bobMicrophone).start()
	time.Sleep(3500 * time.Millisecond)
	cameraSends := rig.announce(bobCamera).start()
	time.Sleep(time.Second)

	aliceSends.end()
	microphoneSends.end()
	cameraSends.end()
	rig.check(rig.finish(alice, bobMicrophone, bobCamera), alice, bobMicrophone, bobCamera)
}

// The longest wait: a joiner's camera never sends, so the recorder waits the
// whole ten seconds for it while their screen sends 300 packets a second.
func TestTapKeepsEveryPacketWhileACameraNeverComes(t *testing.T) {
	t.Parallel()
	rig := startTapTimingRig(t, CaptureAttemptConfig{})
	alice := tapTimingTrack(t, "0", "alice-microphone")
	bobMicrophone := tapTimingTrack(t, "1", "bob-microphone")
	bobScreen := tapTimingTrack(t, "2", "bob-screen")
	bobCamera := tapTimingTrack(t, "3", "bob-camera")

	rig.plan(captureplan.StopStateRunning, alice)
	rig.run()
	rig.awaitStart(alice)
	aliceSends := rig.announce(alice).start()
	time.Sleep(500 * time.Millisecond)

	rig.plan(captureplan.StopStateRunning, alice, bobMicrophone, bobScreen, bobCamera)
	rig.awaitStart(bobMicrophone, bobScreen, bobCamera)
	microphoneSends := rig.announce(bobMicrophone).start()
	screenSends := rig.announce(bobScreen).start()
	time.Sleep(defaultCaptureInitialPlanWait + time.Second)

	aliceSends.end()
	microphoneSends.end()
	screenSends.end()
	rig.check(rig.finish(alice, bobMicrophone, bobScreen, bobCamera), alice, bobMicrophone, bobScreen)
}
