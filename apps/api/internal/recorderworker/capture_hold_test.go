package recorderworker

import (
	"context"
	"net/http"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/capturesignaling"
	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
)

// awayStorage answers every request that saves a piece with a 500 while away, as the API does when its database cuts it off.
type awayStorage struct {
	*captureTestStorage
	away    atomic.Bool
	refused atomic.Int64
}

func (s *awayStorage) check() error {
	if !s.away.Load() {
		return nil
	}
	s.refused.Add(1)
	return HTTPError{Status: http.StatusInternalServerError, Retryable: true}
}

func (s *awayStorage) AccessKey(ctx context.Context, input CaptureKeyRequest) (CaptureDataKey, error) {
	if err := s.check(); err != nil {
		return CaptureDataKey{}, err
	}
	return s.captureTestStorage.AccessKey(ctx, input)
}

func (s *awayStorage) Reserve(ctx context.Context, input BundleReserveRequest) (BundleReservation, error) {
	if err := s.check(); err != nil {
		return BundleReservation{}, err
	}
	return s.captureTestStorage.Reserve(ctx, input)
}

func (s *awayStorage) Finalize(ctx context.Context, input CaptureBundleFinalize) (CaptureBundleUpload, error) {
	if err := s.check(); err != nil {
		return CaptureBundleUpload{}, err
	}
	return s.captureTestStorage.Finalize(ctx, input)
}

func (s *awayStorage) Commit(ctx context.Context, input CaptureBundleCommit) error {
	if err := s.check(); err != nil {
		return err
	}
	return s.captureTestStorage.Commit(ctx, input)
}

// heldCapture is a running capture of one microphone at 200 packets a second, on a three-second lease that a heartbeat renews.
type heldCapture struct {
	tapTestCapture
	storage *awayStorage
	alice   captureplane.PulledCaptureTrack
	done    chan error
}

func startHeldCapture(t *testing.T) heldCapture {
	t.Helper()
	storage := &awayStorage{captureTestStorage: &captureTestStorage{key: bytesOf(0x24)}}
	capture := heldCapture{tapTestCapture: newTapTestCapture(t, storage), storage: storage, alice: capturePlanWatchPulledTrack(t, "0", "alice"), done: make(chan error, 1)}
	renew := func() {
		capture.attempt.mu.Lock()
		capture.attempt.lease = capturesignaling.WorkerLease{Owner: "worker", Token: "lease", ExpiresAt: time.Now().Add(3 * time.Second)}
		capture.attempt.mu.Unlock()
	}
	renew()
	heartbeat := time.NewTicker(200 * time.Millisecond)
	ended := make(chan struct{})
	go func() {
		for {
			select {
			case <-heartbeat.C:
				renew()
			case <-ended:
				return
			}
		}
	}()
	t.Cleanup(func() { heartbeat.Stop(); close(ended) })
	capture.publish(t, 1, captureplan.StopStateRunning)
	go func() { capture.done <- capture.attempt.Run(context.Background()) }()
	waitTapTest(t, capture.done, "the microphone started", func() bool { started, _, _ := capture.sfu.record(); return len(started) == 1 })
	time.Sleep(300 * time.Millisecond)
	return capture
}

func (c heldCapture) publish(t *testing.T, revision captureplane.PlanRevision, stop captureplan.StopState) {
	t.Helper()
	c.plans.next <- capturePlanWatchPlan(t, c.authority, revision, c.now, stop, c.alice)
}

func (c heldCapture) waitDone(t *testing.T) {
	t.Helper()
	select {
	case err := <-c.done:
		if err != nil {
			t.Fatalf("the capture ended with %v, want a clean stop", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the capture did not end")
	}
}

// wantUnbroken fails unless the saved pieces carry at least packets of the microphone with none missing between them.
func (c heldCapture) wantUnbroken(t *testing.T, packets int) {
	t.Helper()
	saved, last := 0, uint16(0)
	for _, upload := range c.storage.uploadHistory {
		bundle, err := recordingbundle.Decrypt(c.storage.key, upload.Body)
		if err != nil {
			t.Fatal(err)
		}
		for _, fragment := range bundle.Fragments {
			for _, packet := range fragment.Packets {
				if saved > 0 && packet.SequenceNumber != last+1 {
					t.Fatalf("the recording lost the packets between %d and %d", last, packet.SequenceNumber)
				}
				saved, last = saved+1, packet.SequenceNumber
			}
		}
	}
	if saved < packets {
		t.Fatalf("the recording has %d packets, want at least %d", saved, packets)
	}
}

func TestACaptureKeepsRecordingWhileItsPiecesCannotBeSaved(t *testing.T) {
	capture := startHeldCapture(t)
	capture.storage.away.Store(true)
	time.Sleep(5 * time.Second) // longer than the first lease, and more than one piece
	capture.storage.away.Store(false)
	waitTapTest(t, capture.done, "the held pieces saved", func() bool {
		capture.storage.mu.Lock()
		defer capture.storage.mu.Unlock()
		return capture.storage.commits > 0
	})
	capture.publish(t, 2, captureplan.StopStateRequested)
	capture.waitDone(t)
	if capture.storage.refused.Load() == 0 {
		t.Fatal("no request failed, so the test proved nothing")
	}
	capture.wantUnbroken(t, 700)
}

func TestAStopIsTakenWhilePiecesCannotBeSaved(t *testing.T) {
	capture := startHeldCapture(t)
	capture.storage.away.Store(true)
	time.Sleep(3 * time.Second)
	capture.publish(t, 2, captureplan.StopStateRequested)
	select {
	case <-capture.sfu.done:
	case err := <-capture.done:
		t.Fatalf("the capture ended with %v before it saved what it held", err)
	case <-time.After(time.Second):
		t.Fatal("the capture went on receiving media after the stop")
	}
	time.Sleep(time.Second)
	capture.storage.away.Store(false)
	capture.waitDone(t)
	capture.wantUnbroken(t, 500)
}

func TestMediaIsKeptWhileTheAPICannotConfirmThePlan(t *testing.T) {
	capture := startHeldCapture(t)
	capture.plans.away.Store(true)
	time.Sleep(4 * time.Second)
	capture.plans.away.Store(false)
	time.Sleep(time.Second)
	capture.publish(t, 2, captureplan.StopStateRequested)
	capture.waitDone(t)
	capture.wantUnbroken(t, 800)
}

func TestAFullHoldStopsReceivingUntilThereIsRoom(t *testing.T) {
	hold := &captureHold{}
	hold.add(captureHoldBytes - captureEventOverhead)
	readers, loop := make(chan captureRuntimeEvent), make(chan captureRuntimeEvent)
	go hold.pass(t.Context(), readers, loop)
	event := captureRuntimeEvent{mid: "0", packet: &rtp.Packet{}}
	readers <- event // fills the hold
	select {
	case readers <- event:
		t.Fatal("a full hold took another packet")
	case <-time.After(3 * holdFullRetry):
	}
	hold.add(-captureEventOverhead) // a piece was saved
	select {
	case readers <- event:
	case <-time.After(time.Second):
		t.Fatal("the hold did not take packets again once a piece was saved")
	}
}

func TestACheckpointStopsAtTheOldestHeldMedia(t *testing.T) {
	hold := &captureHold{}
	readers, loop := make(chan captureRuntimeEvent), make(chan captureRuntimeEvent)
	go hold.pass(t.Context(), readers, loop)
	arrived := time.Date(2026, 12, 23, 13, 0, 0, 0, time.UTC)
	now := arrived.Add(30 * time.Second)
	for second := range 2 {
		readers <- captureRuntimeEvent{mid: "0", packet: &rtp.Packet{}, at: arrived.Add(time.Duration(second) * time.Second)}
	}
	for _, want := range []time.Time{arrived, arrived.Add(time.Second), now} {
		deadline := time.Now().Add(time.Second)
		for !hold.writtenUpTo(now).Equal(want) {
			if time.Now().After(deadline) {
				t.Fatalf("a checkpoint at %s covers up to %s, want %s", now, hold.writtenUpTo(now), want)
			}
			time.Sleep(time.Millisecond)
		}
		if !want.Equal(now) {
			<-loop
		}
	}
}
