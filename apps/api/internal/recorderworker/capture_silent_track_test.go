package recorderworker

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"slices"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

// silentTrackWait is ten seconds of a silent track in these tests.
const (
	silentTrackWait  = 100 * time.Millisecond
	silentSixMinutes = 36 * silentTrackWait
)

// silentTrackCall runs a test over both transports with two tracks that can be
// planned and send nothing. start makes a track send. On the tap both are announced
// at once, as the SFU does for a microphone that is on and sends nothing.
func silentTrackCall(t *testing.T, second string, call func(t *testing.T, rig *tapTimingRig, alice, bob captureplane.PulledCaptureTrack, start func(captureplane.PulledCaptureTrack) *tapTimingPublication)) {
	alice, bob := tapTimingTrack(t, "0", "alice-microphone"), tapTimingTrack(t, "1", second)
	t.Run("webrtc", func(t *testing.T) {
		t.Parallel()
		rig, publications := startWebRTCTimingRig(t, alice, bob)
		rig.attempt.config.InitialPlanWait, rig.attempt.config.SilentTrackWait = captureplan.MinimumWait, silentTrackWait
		call(t, rig, alice, bob, func(track captureplane.PulledCaptureTrack) *tapTimingPublication {
			if track == alice {
				return publications[0].start()
			}
			return publications[1].start()
		})
	})
	t.Run("tap", func(t *testing.T) {
		t.Parallel()
		rig := startTapTimingRig(t, CaptureAttemptConfig{InitialPlanWait: captureplan.MinimumWait, SilentTrackWait: silentTrackWait})
		call(t, rig, alice, bob, func(track captureplane.PulledCaptureTrack) *tapTimingPublication {
			rig.awaitStart(track)
			return rig.announce(track).start()
		})
	})
}

// Everybody is muted and the only track in the plan is a camera that sends
// nothing for six minutes. The attempt goes on, and records the camera whenever
// it starts and the first person who speaks after it.
func TestCaptureOutlastsACameraThatSendsNothing(t *testing.T) {
	t.Parallel()
	silentTrackCall(t, "bob-camera", func(t *testing.T, rig *tapTimingRig, alice, camera captureplane.PulledCaptureTrack, start func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
		rig.plan(captureplan.StopStateRunning, camera)
		rig.run()
		time.Sleep(silentSixMinutes)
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
	t.Parallel()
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

// Bob's microphone is on and sends nothing for six minutes. Alice was heard on this
// connection, so it is alive, and Bob is recorded when his browser sends at last.
func TestASilentMicrophoneEndsNoConnectionThatDelivered(t *testing.T) {
	t.Parallel()
	silentTrackCall(t, "bob-microphone", func(t *testing.T, rig *tapTimingRig, alice, bob captureplane.PulledCaptureTrack, start func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
		rig.plan(captureplan.StopStateRunning, alice)
		rig.run()
		aliceSends := start(alice)
		time.Sleep(time.Second)
		aliceSends.end()
		time.Sleep(200 * time.Millisecond)
		rig.plan(captureplan.StopStateRunning, bob)
		time.Sleep(silentSixMinutes)
		bobSends := start(bob)
		time.Sleep(time.Second)
		bobSends.end()
		rig.check(rig.finish(bob), alice, bob)
	})
}

// A connection that is up but never delivered anything may be dead as a whole, so it
// is replaced when a microphone is planned. Each attempt waits longer for it.
func TestAConnectionThatDeliversNothingEndsWhenAMicrophoneIsPlanned(t *testing.T) {
	t.Parallel()
	for attempt, wait := range map[int]time.Duration{1: 3 * silentTrackWait, 4: 24 * silentTrackWait} {
		silentTrackCall(t, "bob-camera", func(t *testing.T, rig *tapTimingRig, alice, camera captureplane.PulledCaptureTrack, _ func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
			rig.attempt.authority.AttemptCount = attempt
			rig.plan(captureplan.StopStateRunning, alice, camera)
			began := time.Now()
			rig.run()
			if rig.path != "" {
				rig.awaitStart(alice)
				rig.announce(alice)
			}
			select {
			case err := <-rig.done:
				if waited := time.Since(began); !errors.Is(err, errCaptureConnectionSilent) || waited < wait {
					t.Fatalf("attempt %d ended with %v after %v, want the silent connection after %v", attempt, err, waited, wait)
				}
			case <-time.After(wait + 5*time.Second):
				t.Fatalf("attempt %d went on with a dead connection", attempt)
			}
		})
	}
}

func TestTheWaitForADeadConnectionGrowsWithTheAttempt(t *testing.T) {
	attempt := &PionCaptureAttempt{config: CaptureAttemptConfig{}.normalized()}
	watch := newLateTrackWatch(t.Context(), attempt)
	var waits []string
	var all time.Duration
	for attempt.authority.AttemptCount = 1; attempt.authority.AttemptCount <= 10; attempt.authority.AttemptCount++ {
		waits, all = append(waits, watch.connectionWait().String()), all+watch.connectionWait()
	}
	if want := []string{"30s", "1m0s", "2m0s", "4m0s", "8m0s", "10m0s", "10m0s", "10m0s", "10m0s", "10m0s"}; !slices.Equal(waits, want) {
		t.Fatalf("the attempts wait %v, want %v", waits, want)
	}
	if want := 65*time.Minute + 30*time.Second; all != want {
		t.Fatalf("ten attempts last %v, want %v", all, want)
	}
}

// startedPeer has track ready, once it is set.
type startedPeer struct {
	captureTestPeer
	track CaptureMediaTrack
}

func (p *startedPeer) WaitForTrack(ctx context.Context, _ captureplane.ProviderReference) (CaptureMediaTrack, error) {
	if p.track == nil {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	return p.track, nil
}

// silentWatch watches one track that has been silent, by a clock the test sets.
func silentWatch(t *testing.T, peer CapturePeer, track captureplane.PulledCaptureTrack) (*lateTrackWatch, *time.Time) {
	t.Helper()
	start := time.Now()
	now := start
	ctx, cancel := context.WithCancel(t.Context())
	t.Cleanup(cancel)
	watch := newLateTrackWatch(ctx, &PionCaptureAttempt{peer: peer, config: CaptureAttemptConfig{Now: func() time.Time { return now }}.normalized()})
	watch.watching["0"] = &lateTrackEntry{track: track, since: start, logNext: watch.attempt.config.SilentTrackWait, cancel: func() {}}
	return watch, &now
}

// The only microphone starts just after its wait ended and before the attempt heard
// of that. The connection is alive, so the attempt goes on.
func TestAMicrophoneThatStartsAsItsWaitEndsKeepsTheAttempt(t *testing.T) {
	microphone := tapTimingTrack(t, "0", "alice-microphone")
	for _, starts := range []bool{false, true} {
		peer := &startedPeer{}
		if starts {
			peer.track = &captureTestTrack{capture: microphone, codec: "opus"}
		}
		watch, now := silentWatch(t, peer, microphone)
		*now = now.Add(30 * time.Second)
		if _, err := watch.handle(lateTrackResult{track: microphone, err: errCaptureTrackSilent}); errors.Is(err, errCaptureConnectionSilent) == starts {
			t.Fatalf("the microphone started: %v, and the attempt got %v", starts, err)
		}
	}
}

// The log says after ten seconds that a track is silent, and then once a minute.
func TestTheLogRepeatsOnceAMinuteThatATrackIsSilent(t *testing.T) {
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, nil)))
	defer slog.SetDefault(previous)

	camera := tapTimingTrack(t, "0", "bob-camera")
	watch, now := silentWatch(t, &startedPeer{}, camera)
	for range 200 {
		*now = now.Add(time.Second)
		if _, err := watch.handle(lateTrackResult{track: camera, err: errCaptureTrackSilent}); err != nil {
			t.Fatal(err)
		}
	}
	var seconds []int
	for decoder := json.NewDecoder(&logs); decoder.More(); {
		var line struct {
			Event   string `json:"event"`
			Seconds int    `json:"waited_s"`
		}
		if err := decoder.Decode(&line); err != nil {
			t.Fatal(err)
		}
		if line.Event == "recording.capture_track_pending" {
			seconds = append(seconds, line.Seconds)
		}
	}
	if want := []int{10, 70, 130, 190}; !slices.Equal(seconds, want) {
		t.Fatalf("the log said so after %v seconds, want %v", seconds, want)
	}
}
