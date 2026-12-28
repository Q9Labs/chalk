package recorderworker

import (
	"context"
	"errors"
	"fmt"
	"io"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/q9labs/chalk/apps/api/internal/adapters/pion"
	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/recordercapture"
)

// closingConnection is a capture connection that the call server closes when the test says so. The coordinator then
// fails as the real one does, whatever it is asked for.
type closingConnection struct {
	CapturePeer
	captureCoordinator
	gone  atomic.Bool
	ended atomic.Pointer[captureplane.ProviderReference] // the one track that closed while the others go on
}

func (c *closingConnection) Close() error { return c.CapturePeer.Close() }

func (c *closingConnection) Error() error {
	if c.gone.Load() {
		return pion.ErrPeerTerminal
	}
	return c.CapturePeer.Error()
}

func (c *closingConnection) WaitForTrack(ctx context.Context, mid captureplane.ProviderReference) (CaptureMediaTrack, error) {
	track, err := c.CapturePeer.WaitForTrack(ctx, mid)
	if err != nil {
		return nil, err
	}
	return closingTrack{CaptureMediaTrack: track, connection: c}, nil
}

type closingTrack struct {
	CaptureMediaTrack
	connection *closingConnection
}

func (t closingTrack) ReadRTP() (*rtp.Packet, time.Time, error) {
	if ended := t.connection.ended.Load(); ended != nil && *ended == t.MID() {
		return nil, time.Time{}, io.EOF
	}
	return t.CaptureMediaTrack.ReadRTP()
}

type closingCoordinator struct{ *closingConnection }

func (c closingCoordinator) Close(ctx context.Context, force bool) error {
	return c.captureCoordinator.Close(ctx, force)
}

func (c closingCoordinator) Reconcile(ctx context.Context, plan captureplan.Plan) (recordercapture.Snapshot, error) {
	if c.gone.Load() {
		return recordercapture.Snapshot{}, fmt.Errorf("register capture tracks after removals: %w", pion.ErrPeerTerminal)
	}
	return c.captureCoordinator.Reconcile(ctx, plan)
}

func watchClosing(rig *tapTimingRig) *closingConnection {
	connection := &closingConnection{CapturePeer: rig.attempt.peer, captureCoordinator: rig.attempt.coordinator}
	rig.attempt.peer, rig.attempt.coordinator = connection, closingCoordinator{connection}
	return connection
}

func (r *tapTimingRig) wantCleanStop() {
	r.t.Helper()
	select {
	case err := <-r.done:
		if err != nil || len(r.lifecycle.stopped) != 1 {
			r.t.Fatalf("the class ended, but the capture reported %v and %d stops, want a clean stop", err, len(r.lifecycle.stopped))
		}
	case <-time.After(10 * time.Second):
		r.t.Fatal("the capture did not end")
	}
}

// When a class ends, the call server closes the recorder's connection and the API learns of the stop at the same
// moment, in either order. Every sound up to then is in the Recording, so it is complete.
func TestAClassThatEndsIsNoFailure(t *testing.T) {
	const stopIsLate = 300 * time.Millisecond
	for name, end := range map[string]func(rig *tapTimingRig, connection *closingConnection, alice, bob captureplane.PulledCaptureTrack){
		"the connection closes first": func(rig *tapTimingRig, _ *closingConnection, alice, bob captureplane.PulledCaptureTrack) {
			rig.hangUp()
			time.Sleep(stopIsLate)
			rig.plan(captureplan.StopStateRequested, alice, bob)
		},
		"somebody leaves as the connection closes": func(rig *tapTimingRig, connection *closingConnection, alice, bob captureplane.PulledCaptureTrack) {
			connection.gone.Store(true)
			rig.plan(captureplan.StopStateRunning, alice)
			time.Sleep(stopIsLate)
			rig.plan(captureplan.StopStateRequested, alice)
		},
		"the stop comes first": func(rig *tapTimingRig, connection *closingConnection, alice, bob captureplane.PulledCaptureTrack) {
			connection.gone.Store(true)
			rig.plan(captureplan.StopStateRequested, alice, bob)
		},
	} {
		t.Run(name, func(t *testing.T) {
			// Bob's camera sends nothing, so the recorder still waits for it.
			silentTrackCall(t, "bob-camera", func(t *testing.T, rig *tapTimingRig, alice, camera captureplane.PulledCaptureTrack, start func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
				connection := watchClosing(rig)
				rig.plan(captureplan.StopStateRunning, alice, camera)
				rig.run()
				sends := start(alice)
				time.Sleep(700 * time.Millisecond)
				sends.end()
				end(rig, connection, alice, camera)
				rig.wantCleanStop()
			})
		})
	}
}

// refusedCoordinator waits for the call server, which refuses the connection once the class is over.
type refusedCoordinator struct{ captureCoordinator }

func (refusedCoordinator) Bootstrap(ctx context.Context, _ captureplan.Plan) (recordercapture.Snapshot, error) {
	<-ctx.Done()
	return recordercapture.Snapshot{}, errors.New("the call server knows no such class")
}

func TestAClassThatEndsBeforeTheRecorderConnectsIsNoFailure(t *testing.T) {
	silentTrackCall(t, "bob-camera", func(_ *testing.T, rig *tapTimingRig, alice, camera captureplane.PulledCaptureTrack, _ func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
		rig.attempt.coordinator = refusedCoordinator{rig.attempt.coordinator}
		rig.plan(captureplan.StopStateRunning, alice, camera)
		rig.run()
		time.Sleep(300 * time.Millisecond)
		rig.plan(captureplan.StopStateRequested, alice, camera)
		rig.wantCleanStop()
	})
}

// A connection that closes while the class goes on ends the attempt, and the next one starts when it always did: the
// time the recorder spent asking comes off its wait.
func TestAConnectionThatClosesDuringAClassCostsNoMoreThanBefore(t *testing.T) {
	const wait, slack = 5 * time.Second, time.Second // the slack is for the outage, which ends after the asking
	for name, away := range map[string]bool{"the class goes on": false, "the API does not answer": true} {
		t.Run(name, func(t *testing.T) {
			silentTrackCall(t, "bob-camera", func(t *testing.T, rig *tapTimingRig, alice, camera captureplane.PulledCaptureTrack, start func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
				rig.plans.patient.Store(true)
				rig.plan(captureplan.StopStateRunning, alice, camera)
				rig.run()
				sends := start(alice)
				time.Sleep(700 * time.Millisecond)
				sends.end()
				rig.plans.away.Store(away)
				rig.hangUp()
				closed := time.Now()
				back := time.AfterFunc(captureStopWait+100*time.Millisecond, func() { rig.plans.away.Store(false) })
				defer back.Stop()
				var err error
				select {
				case err = <-rig.done:
				case <-time.After(10 * time.Second):
					t.Fatal("the capture did not end")
				}
				if err == nil || len(rig.lifecycle.stopped) != 0 {
					t.Fatalf("the class goes on, but the capture ended with %v and %d stops", err, len(rig.lifecycle.stopped))
				}
				next := captureRetryAt(time.Now(), wait, err).Sub(closed)
				t.Logf("the next attempt starts %s after the connection closed", next.Round(time.Millisecond))
				if next > wait+slack {
					t.Fatalf("the next attempt starts %s after the connection closed, want %s as before", next, wait)
				}
			})
		})
	}
}

// While the recorder asks about a closed track, it records everybody else.
func TestTheOthersAreRecordedWhileTheRecorderAsksAboutAClosedTrack(t *testing.T) {
	silentTrackCall(t, "bob-microphone", func(t *testing.T, rig *tapTimingRig, alice, bob captureplane.PulledCaptureTrack, start func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
		connection := watchClosing(rig)
		rig.plans.patient.Store(true)
		rig.plan(captureplan.StopStateRunning, alice, bob)
		rig.run()
		aliceSends := start(alice)
		bobSends := start(bob)
		time.Sleep(700 * time.Millisecond)
		mid := bob.MID
		if rig.path != "" {
			tracks, err := rig.attempt.coordinator.Snapshot()
			if err != nil {
				t.Fatal(err)
			}
			for _, track := range tracks.Tracks {
				if track.TrackReference == bob.TrackReference {
					mid = track.MID
				}
			}
		}
		bobSends.end()
		connection.ended.Store(&mid)
		time.Sleep(captureStopWait - 500*time.Millisecond)
		aliceSends.end()
		if err := <-rig.done; err == nil {
			t.Fatal("the class goes on, but the capture ended as if it had stopped")
		}
		saved := 0
		for _, bundle := range rig.stored() {
			for _, fragment := range bundle.Fragments {
				if fragment.Track.TrackID == alice.TrackReference.String() {
					saved += len(fragment.Packets)
				}
			}
		}
		if sent := rig.sent[alice.TrackReference.String()]; saved != sent {
			t.Fatalf("the Recording has %d of the %d packets alice sent", saved, sent)
		}
	})
}

// A recorder that is told to stop does not wait for the answer.
func TestTheRecorderStopsWhileItAsksAboutAClosedTrack(t *testing.T) {
	silentTrackCall(t, "bob-camera", func(t *testing.T, rig *tapTimingRig, alice, camera captureplane.PulledCaptureTrack, start func(captureplane.PulledCaptureTrack) *tapTimingPublication) {
		rig.plans.patient.Store(true)
		rig.plan(captureplan.StopStateRunning, alice, camera)
		ctx, stop := context.WithCancel(t.Context())
		defer stop()
		go func() { rig.done <- rig.attempt.Run(ctx) }()
		sends := start(alice)
		time.Sleep(700 * time.Millisecond)
		sends.end()
		rig.hangUp()
		time.Sleep(200 * time.Millisecond)
		stop()
		stopped := time.Now()
		err := <-rig.done
		if took := time.Since(stopped); !errors.Is(err, context.Canceled) || took > time.Second {
			t.Fatalf("the capture ended %s after it was told to stop, with %v", took, err)
		}
	})
}

func TestOnlyTheTimeSpentAskingComesOffTheWait(t *testing.T) {
	now := time.Now()
	for name, test := range map[string]struct {
		cause error
		want  time.Duration
	}{
		"another failure": {errors.New("storage failed"), 5 * time.Second},
		"closed track":    {errors.Join(captureClosedError{cause: io.EOF, asked: 2 * time.Second}, errors.New("flush")), 3 * time.Second},
		"longer than it":  {captureClosedError{cause: io.EOF, asked: 6 * time.Second}, 0},
	} {
		if got := captureRetryAt(now, 5*time.Second, test.cause).Sub(now); got != test.want {
			t.Errorf("%s: the next attempt waits %s, want %s", name, got, test.want)
		}
	}
}
