package recorderworker

import (
	"context"
	"errors"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/recordercapture"
)

// A pull that hangs holds a joiner for five seconds at most and a stop not at all,
// each with room for a busy machine.
const (
	silentJoinWithin = 6500 * time.Millisecond
	silentStopWithin = 1500 * time.Millisecond
)

// hangingCoordinator never gets an answer to PullAgain, as when the API hangs.
type hangingCoordinator struct {
	captureCoordinator
	hanging chan struct{}

	mu      sync.Mutex
	applied []captureplane.PlanRevision
}

func hangPullAgain(rig *tapTimingRig) *hangingCoordinator {
	hung := &hangingCoordinator{captureCoordinator: rig.attempt.coordinator, hanging: make(chan struct{}, 16)}
	rig.attempt.coordinator = hung
	return hung
}

func (c *hangingCoordinator) PullAgain(ctx context.Context, _ []captureplane.PulledCaptureTrack) (recordercapture.Snapshot, error) {
	c.hanging <- struct{}{}
	<-ctx.Done()
	return recordercapture.Snapshot{}, ctx.Err()
}

func (c *hangingCoordinator) Reconcile(ctx context.Context, plan captureplan.Plan) (recordercapture.Snapshot, error) {
	c.mu.Lock()
	c.applied = append(c.applied, plan.Revision())
	c.mu.Unlock()
	return c.captureCoordinator.Reconcile(ctx, plan)
}

func (c *hangingCoordinator) awaitHang(t *testing.T) {
	t.Helper()
	select {
	case <-c.hanging:
	case <-time.After(2 * silentJoinWithin):
		t.Fatal("the silent track was not pulled again")
	}
}

// awaitPlan returns how long it took from now until revision was applied.
func (c *hangingCoordinator) awaitPlan(t *testing.T, revision captureplane.PlanRevision) time.Duration {
	t.Helper()
	asked := time.Now()
	for time.Since(asked) < 2*silentJoinWithin {
		c.mu.Lock()
		applied := slices.Contains(c.applied, revision)
		c.mu.Unlock()
		if applied {
			return time.Since(asked)
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("plan %d was never applied", revision)
	return 0
}

func (c *hangingCoordinator) checkOrder(t *testing.T) {
	t.Helper()
	c.mu.Lock()
	defer c.mu.Unlock()
	if !slices.IsSorted(c.applied) {
		t.Errorf("the plans were applied in the order %v", c.applied)
	}
}

// The API hangs whenever the silent camera is pulled again. Bob's microphone joins
// during one of these pulls and waits no longer than the limit, the stop ends the
// next one at once, and Alice loses nothing.
func TestAHangingPullHoldsNobodyLongerThanItsLimit(t *testing.T) {
	alice, camera, bob := tapTimingTrack(t, "0", "alice-microphone"), tapTimingTrack(t, "1", "bob-camera"), tapTimingTrack(t, "2", "bob-microphone")
	silentTrackRigs(t, []captureplane.PulledCaptureTrack{alice, camera, bob}, func(t *testing.T, rig *tapTimingRig, start func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
		hung := hangPullAgain(rig)
		rig.plan(captureplan.StopStateRunning, alice, camera)
		rig.run()
		aliceSends := start(alice)
		hung.awaitHang(t)
		rig.plan(captureplan.StopStateRunning, alice, camera, bob)
		if waited := hung.awaitPlan(t, rig.revision); waited > silentJoinWithin {
			t.Errorf("the joiner waited %v, want at most %v", waited, silentJoinWithin)
		}
		bobSends := start(bob)
		hung.awaitHang(t)
		time.Sleep(time.Second)
		aliceSends.end()
		bobSends.end()
		stopped := time.Now()
		stored := rig.finish(alice, camera, bob)
		if waited := time.Since(stopped); waited > silentStopWithin {
			t.Errorf("the stop took %v while a pull hangs, want at most %v", waited, silentStopWithin)
		}
		rig.check(stored, alice, bob)
		hung.checkOrder(t)
	})
}

// Bob turns the silent camera off, joins with a microphone that says nothing yet,
// and the Recording stops, all while one pull hangs. The stop waits neither for the
// pull nor for the microphone's first packet.
func TestAStopBehindOtherPlansEndsAHangingPull(t *testing.T) {
	camera, bob := tapTimingTrack(t, "0", "bob-camera"), tapTimingTrack(t, "1", "bob-microphone")
	silentTrackRigs(t, []captureplane.PulledCaptureTrack{camera, bob}, func(t *testing.T, rig *tapTimingRig, _ func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
		rig.attempt.config.InitialPlanWait = 3 * time.Second
		hung := hangPullAgain(rig)
		rig.plan(captureplan.StopStateRunning, camera)
		rig.run()
		hung.awaitHang(t)
		rig.plan(captureplan.StopStateRunning, bob)
		stopped := time.Now()
		rig.finish(bob)
		if waited := time.Since(stopped); waited > silentStopWithin {
			t.Errorf("the stop took %v behind another plan, want at most %v", waited, silentStopWithin)
		}
		hung.checkOrder(t)
	})
}

// failingPull closes the track and then fails to pull it, the first time.
type failingPull struct {
	*webRTCTimingCoordinator
	peer   *capturePionPeer
	others []captureplane.PulledCaptureTrack
	failed bool
}

func (c *failingPull) PullAgain(ctx context.Context, tracks []captureplane.PulledCaptureTrack) (recordercapture.Snapshot, error) {
	if c.failed {
		return c.webRTCTimingCoordinator.PullAgain(ctx, tracks)
	}
	c.failed = true
	return recordercapture.Snapshot{}, errors.Join(errors.New("the pull failed"), c.peer.RegisterTracks(c.others))
}

// failingTap releases the track and then fails to start it anew, the first time.
type failingTap struct {
	*LocalTapPeer
	planned []captureplane.PulledCaptureTrack
	failed  bool
}

func (p *failingTap) RegisterTracks(tracks []captureplane.PulledCaptureTrack) error {
	if p.planned == nil {
		p.planned = tracks
	} else if !p.failed {
		p.failed = true
		others := slices.DeleteFunc(slices.Clone(tracks), func(track captureplane.PulledCaptureTrack) bool { return !slices.Contains(p.planned, track) })
		return errors.Join(errors.New("the start failed"), p.LocalTapPeer.RegisterTracks(others))
	}
	return p.LocalTapPeer.RegisterTracks(tracks)
}

// Bob's silent microphone is closed and the new pull fails. Nobody else notices,
// waiting on the closed MID ends nothing, and the next try brings Bob in.
func TestATrackComesBackAfterAPullThatFailedHalfway(t *testing.T) {
	silentTrackCall(t, "bob-microphone", func(t *testing.T, rig *tapTimingRig, alice, bob captureplane.PulledCaptureTrack, start func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
		if peer, ok := rig.attempt.peer.(*LocalTapPeer); ok {
			coordinator, err := recordercapture.NewTapCoordinator(rig.attempt.authority, &failingTap{LocalTapPeer: peer}, recordercapture.Config{})
			if err != nil {
				t.Fatal(err)
			}
			rig.attempt.coordinator = coordinator
		} else {
			again := bob
			again.MID = "2"
			rig.attempt.coordinator = &failingPull{
				webRTCTimingCoordinator: rig.attempt.coordinator.(*webRTCTimingCoordinator), peer: rig.attempt.peer.(*capturePionPeer),
				others: []captureplane.PulledCaptureTrack{alice, again},
			}
		}
		rig.plan(captureplan.StopStateRunning, alice, bob)
		rig.run()
		aliceSends := start(alice)
		if rig.path != "" {
			rig.awaitStart(bob) // for the plan
			rig.awaitStart(bob) // for the old MID, after the failure
		} else {
			rig.awaitStart(bob)
			time.Sleep(silentTrackWait / 2)
		}
		bobSends := start(bob)
		time.Sleep(time.Second)
		aliceSends.end()
		bobSends.end()
		rig.check(rig.finish(alice, bob), alice, bob)
	})
}

type startedPeer struct {
	captureTestPeer
	track CaptureMediaTrack
}

func (p *startedPeer) WaitForTrack(ctx context.Context, _ captureplane.ProviderReference) (CaptureMediaTrack, error) {
	if p.track == nil {
		return nil, ctx.Err()
	}
	return p.track, nil
}

// The only microphone starts just after its last wait ended and before the attempt
// heard of that. The connection is alive, so the attempt goes on.
func TestAMicrophoneThatStartsAsItsWaitEndsKeepsTheAttempt(t *testing.T) {
	microphone := tapTimingTrack(t, "0", "alice-microphone")
	for _, starts := range []bool{false, true} {
		peer := &startedPeer{}
		if starts {
			peer.track = &captureTestTrack{capture: microphone, codec: "opus"}
		}
		watch := newLateTrackWatch(t.Context(), &PionCaptureAttempt{peer: peer, config: CaptureAttemptConfig{}.normalized()})
		watch.watching["0"] = &lateTrackEntry{track: microphone, since: time.Now(), pulls: silentConnectionPulls - 1, cancel: func() {}}
		if _, err := watch.handle(lateTrackResult{track: microphone, err: errCaptureTrackSilent}); errors.Is(err, errCaptureConnectionSilent) == starts {
			t.Fatalf("the microphone started: %v, and the attempt got %v", starts, err)
		}
	}
}

// A track is due to be pulled again, and a plan that was held back retires it first.
// Nothing is pulled for it.
func TestATrackThatLeftThePlanIsNotPulledAgain(t *testing.T) {
	watch := newLateTrackWatch(t.Context(), &PionCaptureAttempt{})
	watch.silent = []captureplane.PulledCaptureTrack{tapTimingTrack(t, "0", "bob-microphone")}
	if events := make(chan capturePlanEvent); watch.plans(events) != events || watch.pulling {
		t.Fatal("a track that left the plan was pulled again")
	}
}
