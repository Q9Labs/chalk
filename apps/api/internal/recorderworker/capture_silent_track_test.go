package recorderworker

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/recordercapture"
)

// silentTrackWait is ten seconds of a silent track in these tests, and
// silentSixMinutes lies between the fifth time it is pulled again and the sixth.
const (
	silentTrackWait  = 200 * time.Millisecond
	silentSixMinutes = 36 * silentTrackWait
	silentPulls      = 5
)

func (c *captureTestCoordinator) PullAgain(context.Context, []captureplane.PulledCaptureTrack) (recordercapture.Snapshot, error) {
	return recordercapture.Snapshot{PlanRevision: 1}, nil
}

// silentTrackCall runs a test over both transports with two tracks that can be
// planned and send nothing. start makes a track send.
func silentTrackCall(t *testing.T, second string, call func(t *testing.T, rig *tapTimingRig, alice, bob captureplane.PulledCaptureTrack, start func(captureplane.PulledCaptureTrack) *tapTimingPublication)) {
	alice, bob := tapTimingTrack(t, "0", "alice-microphone"), tapTimingTrack(t, "1", second)
	// The second track's first pull is dead: what is sent arrives on the next.
	again := bob
	again.MID = "2"
	silentTrackRigs(t, []captureplane.PulledCaptureTrack{alice, bob, again}, func(t *testing.T, rig *tapTimingRig, start func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
		call(t, rig, alice, bob, start)
	})
}

// silentTrackRigs runs a test over both transports. On WebRTC the tracks are all
// there are, and one that is listed twice sends on its last MID.
func silentTrackRigs(t *testing.T, tracks []captureplane.PulledCaptureTrack, call func(t *testing.T, rig *tapTimingRig, start func(captureplane.PulledCaptureTrack) *tapTimingPublication)) {
	t.Run("webrtc", func(t *testing.T) {
		t.Parallel()
		rig, publications := startWebRTCTimingRig(t, tracks...)
		rig.attempt.config.InitialPlanWait, rig.attempt.config.SilentTrackWait = captureplan.MinimumWait, silentTrackWait
		sends := map[captureplane.ProviderReference]*tapTimingPublication{}
		for _, publication := range publications {
			sends[publication.track.TrackReference] = publication
		}
		call(t, rig, func(track captureplane.PulledCaptureTrack) *tapTimingPublication {
			return sends[track.TrackReference].start()
		})
	})
	t.Run("tap", func(t *testing.T) {
		t.Parallel()
		rig := startTapTimingRig(t, CaptureAttemptConfig{InitialPlanWait: captureplan.MinimumWait, SilentTrackWait: silentTrackWait})
		call(t, rig, func(track captureplane.PulledCaptureTrack) *tapTimingPublication {
			rig.awaitStart(track)
			publication := rig.announce(track)
			rig.mu.Lock()
			rig.live[track.TrackReference.String()] = publication
			rig.mu.Unlock()
			return publication.start()
		})
	})
}

// checkPulls fails unless the recorder asked for track again as often as its
// silence calls for.
func (r *tapTimingRig) checkPulls(track captureplane.PulledCaptureTrack) {
	r.t.Helper()
	r.mu.Lock()
	defer r.mu.Unlock()
	pulls := r.starts[track.TrackReference.String()]
	if r.path != "" {
		pulls-- // the tap also counts the first time
	}
	if pulls != silentPulls {
		r.t.Errorf("%s was pulled again %d times in six minutes, want %d", track.TrackReference, pulls, silentPulls)
	}
}

// Everybody is muted and the only track in the plan is a camera that sends
// nothing for six minutes. The attempt goes on, and records the camera whenever
// it starts and the first person who speaks after it.
func TestCaptureOutlastsACameraThatSendsNothing(t *testing.T) {
	silentTrackCall(t, "bob-camera", func(t *testing.T, rig *tapTimingRig, alice, camera captureplane.PulledCaptureTrack, start func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
		rig.plan(captureplan.StopStateRunning, camera)
		rig.run()
		time.Sleep(silentSixMinutes)
		rig.checkPulls(camera)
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
	silentTrackCall(t, "bob-camera", func(t *testing.T, rig *tapTimingRig, alice, camera captureplane.PulledCaptureTrack, start func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
		rig.plan(captureplan.StopStateRunning, alice)
		rig.run()
		aliceSends := start(alice)
		time.Sleep(time.Second)
		aliceSends.end()
		time.Sleep(200 * time.Millisecond)
		rig.plan(captureplan.StopStateRunning, camera)
		time.Sleep(silentSixMinutes)
		cameraSends := start(camera)
		time.Sleep(time.Second)
		cameraSends.end()
		rig.check(rig.finish(camera), alice, camera)
	})
}

// A camera that stays silent for six minutes is pulled again five times, and the
// person who speaks all the while loses nothing.
func TestPullingASilentCameraAgainDisturbsNobody(t *testing.T) {
	silentTrackCall(t, "bob-camera", func(t *testing.T, rig *tapTimingRig, alice, camera captureplane.PulledCaptureTrack, start func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
		rig.plan(captureplan.StopStateRunning, alice, camera)
		rig.run()
		aliceSends := start(alice)
		time.Sleep(silentSixMinutes)
		aliceSends.end()
		rig.checkPulls(camera)
		rig.check(rig.finish(alice, camera), alice)
	})
}

// The first pull of a microphone is dead: its owner speaks and nothing arrives
// until the recorder asks again.
func TestCapturePullsADeadTrackAgain(t *testing.T) {
	silentTrackCall(t, "bob-microphone", func(t *testing.T, rig *tapTimingRig, alice, bob captureplane.PulledCaptureTrack, start func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
		rig.plan(captureplan.StopStateRunning, alice, bob)
		rig.run()
		aliceSends := start(alice)
		if rig.path != "" {
			rig.awaitStart(bob) // and never answers
		}
		rig.awaitStart(bob)
		time.Sleep(silentTrackWait / 2)
		bobSends := start(bob)
		time.Sleep(time.Second)
		aliceSends.end()
		bobSends.end()
		rig.check(rig.finish(alice, bob), alice, bob)
	})
}

// A connection that is up but never delivered anything is dead as a whole. It is
// replaced once a microphone was silent on it for a minute.
func TestAConnectionThatDeliversNothingEndsWhenAMicrophoneIsPlanned(t *testing.T) {
	silentTrackCall(t, "bob-camera", func(t *testing.T, rig *tapTimingRig, alice, camera captureplane.PulledCaptureTrack, _ func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
		rig.plan(captureplan.StopStateRunning, alice, camera)
		rig.run()
		began := time.Now()
		select {
		case err := <-rig.done:
			if waited := time.Since(began); !errors.Is(err, errCaptureConnectionSilent) || waited < 6*silentTrackWait {
				t.Fatalf("the attempt ended with %v after %v, want the silent connection after %v", err, waited, 6*silentTrackWait)
			}
		case <-time.After(silentSixMinutes):
			t.Fatal("the attempt went on with a dead connection")
		}
	})
}
