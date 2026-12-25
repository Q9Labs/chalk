package recorderworker

import (
	"context"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

// captureStarts keeps when a Recording started, for a test that looks while the capture runs.
type captureStarts struct {
	captureTestLifecycle
	mu sync.Mutex
}

func watchStarts(rig *tapTimingRig) *captureStarts {
	starts := &captureStarts{}
	rig.attempt.lifecycle = starts
	return starts
}

func (s *captureStarts) Ready(ctx context.Context, event CaptureReadyEvent) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.captureTestLifecycle.Ready(ctx, event)
}

func (s *captureStarts) all() []CaptureReadyEvent {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.ready)
}

// A camera is on, sends nothing and is the only track. Nothing is recorded yet, so the Recording and its counted time
// start with the first packet, whoever sends it.
func TestARecordingOfSilentTracksStartsWithItsFirstPacket(t *testing.T) {
	t.Parallel()
	silentTrackCall(t, "bob-camera", func(t *testing.T, rig *tapTimingRig, alice, camera captureplane.PulledCaptureTrack, start func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
		starts := watchStarts(rig)
		rig.plan(captureplan.StopStateRunning, camera)
		rig.run()
		time.Sleep(silentSixMinutes)
		rig.plan(captureplan.StopStateRunning, alice, camera)
		time.Sleep(200 * time.Millisecond)
		if started := starts.all(); len(started) > 0 || len(rig.stored()) > 0 {
			t.Fatalf("the Recording started before its first packet: %+v", started)
		}
		spoke := time.Now()
		aliceSends := start(alice)
		time.Sleep(time.Second)
		aliceSends.end()
		rig.check(rig.finish(alice, camera), alice)
		if started := starts.all(); len(started) != 1 || started[0].NoPublisher || started[0].At.Before(spoke) {
			t.Fatalf("the Recording started at %+v, want once and not before %v", started, spoke)
		}
	})
}

// The call ends before the API has confirmed the first packet. The Recording still starts with it and keeps all of it.
func TestACallThatEndsBeforeItsFirstPacketIsConfirmedKeepsIt(t *testing.T) {
	t.Parallel()
	silentTrackCall(t, "bob-camera", func(t *testing.T, rig *tapTimingRig, alice, camera captureplane.PulledCaptureTrack, start func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
		starts := watchStarts(rig)
		rig.plans.patient.Store(true)
		rig.attempt.config.PlanWait = 10 * time.Second
		rig.plan(captureplan.StopStateRunning, camera)
		rig.run()
		time.Sleep(silentSixMinutes)
		rig.plan(captureplan.StopStateRunning, alice, camera)
		time.Sleep(200 * time.Millisecond)
		spoke := time.Now()
		aliceSends := start(alice)
		time.Sleep(time.Second)
		aliceSends.end()
		if started := starts.all(); len(started) > 0 || len(rig.stored()) > 0 {
			t.Fatalf("the first packet was confirmed before the call ended: %+v", started)
		}
		rig.check(rig.finish(alice, camera), alice)
		if started := starts.all(); len(started) != 1 || started[0].NoPublisher || started[0].At.Before(spoke) {
			t.Fatalf("the Recording started at %+v, want once and not before %v", started, spoke)
		}
	})
}

// Once the silent camera is off, nobody has anything on, and such a Recording starts at once as it always did: only a
// started one can be stopped by its host.
func TestARecordingStartsWhenItsOnlySilentTrackLeaves(t *testing.T) {
	t.Parallel()
	silentTrackCall(t, "bob-camera", func(t *testing.T, rig *tapTimingRig, _, camera captureplane.PulledCaptureTrack, _ func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
		starts := watchStarts(rig)
		rig.plan(captureplan.StopStateRunning, camera)
		rig.run()
		time.Sleep(5 * silentTrackWait)
		left := time.Now()
		rig.plan(captureplan.StopStateRunning)
		waitTapTest(t, rig.done, "the Recording started", func() bool { return len(starts.all()) > 0 })
		rig.finish()
		if started := starts.all(); len(started) != 1 || !started[0].NoPublisher || started[0].At.Before(left) {
			t.Fatalf("the Recording started at %+v, want once without a publisher and not before %v", started, left)
		}
	})
}

func TestACaptureOfOnlySilentTracksStopsWithoutARecording(t *testing.T) {
	t.Parallel()
	silentTrackCall(t, "bob-camera", func(t *testing.T, rig *tapTimingRig, _, camera captureplane.PulledCaptureTrack, _ func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
		starts := watchStarts(rig)
		rig.plan(captureplan.StopStateRunning, camera)
		rig.run()
		time.Sleep(5 * silentTrackWait)
		rig.finish(camera)
		if started := starts.all(); len(started) > 0 || len(rig.stored()) > 0 {
			t.Fatalf("nothing was sent, and the Recording started: %+v, with %d pieces", started, len(rig.stored()))
		}
	})
}

// A camera can stay silent for a whole class. The worker asks about the plan quickly only while the first media is
// expected, and at the usual pace after that.
func TestTheWorkerAsksAtTheUsualPaceWhileEveryTrackStaysSilent(t *testing.T) {
	t.Parallel()
	camera := tapTimingTrack(t, "0", "bob-camera")
	rig := startTapTimingRig(t, CaptureAttemptConfig{InitialPlanWait: 100 * time.Millisecond, SilentTrackWait: silentTrackWait})
	rig.plans.patient.Store(true)
	rig.plan(captureplan.StopStateRunning, camera)
	rig.run()
	rig.awaitStart(camera)
	time.Sleep(500 * time.Millisecond)
	before := rig.plans.asked()
	time.Sleep(2 * time.Second)
	if asked := rig.plans.asked() - before; asked > 1 {
		t.Fatalf("the worker asked %d times in two seconds, want once in %v", asked, captureplan.WakeFallback)
	}
	rig.finish(camera)
}
