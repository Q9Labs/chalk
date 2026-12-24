package recorderworker

import (
	"bytes"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

// startTapTimingCall runs a Recording with alice's microphone and hands over
// once it has recorded half a second.
func startTapTimingCall(t *testing.T) (*tapTimingRig, captureplane.PulledCaptureTrack, *tapTimingPublication) {
	t.Helper()
	rig := startTapTimingRig(t, CaptureAttemptConfig{})
	alice := tapTimingTrack(t, "0", "alice-microphone")
	rig.plan(captureplan.StopStateRunning, alice)
	rig.run()
	rig.awaitStart(alice)
	sends := rig.announce(alice).start()
	time.Sleep(500 * time.Millisecond)
	return rig, alice, sends
}

// A muted microphone is announced long before its first sound. Its place is the
// first sound, not the announcement.
func TestTapPlacesAMicrophoneThatStartsAfterItsAnnouncement(t *testing.T) {
	t.Parallel()
	rig, alice, aliceSends := startTapTimingCall(t)
	bob := tapTimingTrack(t, "1", "bob-microphone")
	rig.plan(captureplan.StopStateRunning, alice, bob)
	rig.awaitStart(bob)
	bobSends := rig.announce(bob)
	time.Sleep(2 * time.Second)
	bobSends.start()
	time.Sleep(time.Second)
	aliceSends.end()
	bobSends.end()
	rig.check(rig.finish(alice, bob), alice, bob)
}

// Somebody leaves and comes back on a new connection, with a camera that starts
// late and a screen that never sends.
func TestTapPlacesSomebodyWhoLeavesAndReturns(t *testing.T) {
	t.Parallel()
	rig, alice, aliceSends := startTapTimingCall(t)
	bob := tapTimingTrack(t, "1", "bob-microphone")
	rig.plan(captureplan.StopStateRunning, alice, bob)
	rig.awaitStart(bob)
	bobSends := rig.announce(bob).start()
	time.Sleep(time.Second)
	bobSends.end()
	time.Sleep(200 * time.Millisecond)
	rig.plan(captureplan.StopStateRunning, alice)
	time.Sleep(time.Second)

	again := tapTimingTrack(t, "2", "bob-microphone")
	again.OwnerReference, again.TrackReference = "owner-bob-again", "track-bob-microphone-again"
	camera := tapTimingTrack(t, "3", "bob-camera")
	screen := tapTimingTrack(t, "4", "bob-screen")
	rig.plan(captureplan.StopStateRunning, alice, again, camera, screen)
	rig.awaitStart(again, camera, screen)
	againSends := rig.announce(again).start()
	time.Sleep(1500 * time.Millisecond)
	cameraSends := rig.announce(camera).start()
	time.Sleep(time.Second)

	aliceSends.end()
	againSends.end()
	cameraSends.end()
	rig.check(rig.finish(alice, again, camera, screen), alice, bob, again, camera)
}

// A phone that takes a call stops the microphone's RTP clock with nobody muting
// it. The SFU's sender reports show that to a WebRTC capture; the tap's arrival
// times must show it too.
func TestTapMovesASenderWhoseClockStoodStill(t *testing.T) {
	t.Parallel()
	rig, alice, aliceSends := startTapTimingCall(t)
	bob := tapTimingTrack(t, "1", "bob-microphone")
	rig.plan(captureplan.StopStateRunning, alice, bob)
	rig.awaitStart(bob)
	bobSends := rig.announce(bob).start()
	time.Sleep(time.Second)
	bobSends.end()
	bobSends.frozen = 4 * time.Second
	time.Sleep(bobSends.frozen)
	bobSends.resume()
	time.Sleep(8 * time.Second)
	aliceSends.end()
	bobSends.end()
	stored := rig.finish(alice, bob)
	rig.check(stored, alice)
	sound := stored[bob.TrackReference.String()]
	if len(sound) != rig.sent[bob.TrackReference.String()] {
		t.Fatalf("the Recording has %d of %d packets", len(sound), rig.sent[bob.TrackReference.String()])
	}
	if last := sound[len(sound)-1]; last.late.Abs() > tapTimingTolerance {
		t.Fatalf("eight seconds after the clock stood still, sound plays %v from its true time", last.late)
	}
}

// A replacement worker, or the same worker after the call server restarted,
// continues the Recording's clock and must place everyone on it.
func TestTapPlacesEverybodyAfterARestart(t *testing.T) {
	t.Parallel()
	rig := startTapTimingRig(t, CaptureAttemptConfig{})
	readyAt := time.Now().UTC().Add(-30 * time.Second)
	rig.attempt.authority.CaptureReadyAt = &readyAt
	rig.attempt.ready = true
	alice := tapTimingTrack(t, "0", "alice-microphone")
	bob := tapTimingTrack(t, "1", "bob-microphone")
	camera := tapTimingTrack(t, "2", "bob-camera")
	rig.plan(captureplan.StopStateRunning, alice, bob, camera)
	rig.run()
	rig.awaitStart(alice, bob, camera)
	aliceSends := rig.announce(alice).start()
	bobSends := rig.announce(bob).start()
	time.Sleep(2 * time.Second)
	cameraSends := rig.announce(camera).start()
	time.Sleep(time.Second)
	aliceSends.end()
	bobSends.end()
	cameraSends.end()
	rig.check(rig.finish(alice, bob, camera), alice, bob, camera)
}

// An arrival stamp that cannot be true is replaced by the time the packet
// reached the recorder, and the log says so once per track.
func TestTapReplacesAnImpossibleArrivalTimeAndSaysSo(t *testing.T) {
	log := captureTestLog(t)
	rig, alice, aliceSends := startTapTimingCall(t)
	recorded := []captureplane.PulledCaptureTrack{alice}
	for name, stamp := range map[string]func(time.Time) int64{
		"none":        func(time.Time) int64 { return 0 },
		"in-a-minute": func(now time.Time) int64 { return now.Add(time.Minute).UnixNano() },
		"an-hour-ago": func(now time.Time) int64 { return now.Add(-time.Hour).UnixNano() },
	} {
		bob := tapTimingTrack(t, name, "bob-microphone")
		bob.TrackReference = captureplane.ProviderReference("track-stamped-" + name)
		rig.plan(captureplan.StopStateRunning, alice, bob)
		rig.awaitStart(bob)
		bobSends := rig.announce(bob)
		bobSends.stamp = stamp
		bobSends.start()
		time.Sleep(500 * time.Millisecond)
		bobSends.end()
		time.Sleep(300 * time.Millisecond)
		recorded = append(recorded, bob)
	}
	aliceSends.end()
	rig.check(rig.finish(alice), recorded...)
	if warned := strings.Count(log.String(), "recording.capture_tap_arrival_invalid"); warned != 3 {
		t.Fatalf("%d warnings for 3 tracks with impossible arrival times:\n%s", warned, log.String())
	}
}

type captureTestLogBuffer struct {
	mu     sync.Mutex
	buffer bytes.Buffer
}

func (b *captureTestLogBuffer) Write(line []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.Write(line)
}

func (b *captureTestLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.String()
}

// captureTestLog collects the default log for one test, which must not run in parallel.
func captureTestLog(t *testing.T) *captureTestLogBuffer {
	t.Helper()
	log := &captureTestLogBuffer{}
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(log, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })
	return log
}
