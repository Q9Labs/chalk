package recorderworker

import (
	"context"
	"encoding/binary"
	"net"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
	"github.com/q9labs/chalk/features/media/sfu/protocol/taptest"
)

// tapTimingTolerance is how far a stored picture or sound may sit from the
// moment the SFU received it.
const tapTimingTolerance = 100 * time.Millisecond

// tapTimingRig records one call over the local tap. The test decides when each
// publication starts, and every packet carries the instant its sender's clock
// stood at, so the stored Recording can be checked against the truth.
type tapTimingRig struct {
	t         *testing.T
	path      string
	attempt   *PionCaptureAttempt
	authority captureplan.PlanAuthority
	plans     *tapTestPlans
	revision  captureplane.PlanRevision
	now       time.Time
	storage   *captureTestStorage
	bundles   *tapTimingBundles
	lifecycle *captureTestLifecycle
	done      chan error

	mu     sync.Mutex
	writer *protocol.CaptureTapWriter
	asked  map[string]bool
	starts map[string]int
	// live are the publications the SFU announces again each time it is asked.
	live   map[string]*tapTimingPublication
	stream uint32
	sent   map[string]int
}

// tapTimingBundles is storage whose next reservation can take a while.
type tapTimingBundles struct {
	CaptureBundleSink
	stall atomic.Int64
}

func (b *tapTimingBundles) Reserve(ctx context.Context, input BundleReserveRequest) (BundleReservation, error) {
	time.Sleep(time.Duration(b.stall.Swap(0)))
	return b.CaptureBundleSink.Reserve(ctx, input)
}

func startTapTimingRig(t *testing.T, config CaptureAttemptConfig) *tapTimingRig {
	t.Helper()
	rig := &tapTimingRig{
		t: t, path: filepath.Join(taptest.SocketDir(t, "taptiming"), "capture.sock"), now: time.Now().UTC(),
		plans: &tapTestPlans{next: make(chan captureplan.Plan, 8)}, storage: &captureTestStorage{key: bytesOf(0x24)}, lifecycle: &captureTestLifecycle{},
		done: make(chan error, 1), asked: map[string]bool{}, starts: map[string]int{}, live: map[string]*tapTimingPublication{}, sent: map[string]int{},
	}
	rig.bundles = &tapTimingBundles{CaptureBundleSink: rig.storage}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: rig.path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	go rig.serve(listener)
	factory, err := NewPionCaptureAttemptFactory(PionCaptureAttemptFactoryConfig{
		Signaling: &tapTestSignaling{}, Plans: rig.plans, Keys: rig.storage, Objects: rig.storage, Bundles: rig.bundles, Lifecycle: rig.lifecycle,
		CaptureTapPath: rig.path, Attempt: config,
	})
	if err != nil {
		t.Fatal(err)
	}
	created, err := factory.NewCaptureAttempt(t.Context(), tapTestClaim(t, rig.now))
	if err != nil {
		t.Fatal(err)
	}
	rig.attempt = created.(*PionCaptureAttempt)
	authority := rig.attempt.authority
	rig.authority = captureplan.PlanAuthority{
		PlanHandle: authority.PlanHandle, TenantID: authority.TenantID, SpaceID: authority.SpaceID, EpisodeID: authority.EpisodeID,
		RecordingID: authority.RecordingID, JobID: authority.JobID, AttemptCount: authority.AttemptCount,
		FencingGeneration: authority.FencingGeneration, CaptureEpoch: authority.CaptureEpoch, EnvelopeDigest: authority.EnvelopeDigest,
	}
	return rig
}

func (r *tapTimingRig) serve(listener *net.UnixListener) {
	conn, err := listener.AcceptUnix()
	if err != nil {
		return
	}
	writer, err := protocol.NewCaptureTapWriter(conn, protocol.DefaultCaptureTapWriterConfig())
	if err != nil {
		_ = conn.Close()
		return
	}
	defer writer.Close()
	r.mu.Lock()
	r.writer = writer
	r.mu.Unlock()
	reader := protocol.NewCaptureTapFrameReader(conn)
	for {
		frameType, payload, err := reader.Read()
		if err != nil {
			return
		}
		if frameType != protocol.CaptureTapFrameStart {
			continue
		}
		start, err := protocol.DecodeCaptureTapStart(payload)
		if err != nil {
			continue
		}
		for _, selector := range start.Tracks {
			if publication := r.askedFor(selector.Track); publication != nil {
				publication.announce()
			}
		}
	}
}

// askedFor counts one request for a track, and returns its publication when the
// SFU has it to announce.
func (r *tapTimingRig) askedFor(track string) *tapTimingPublication {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.asked[track] = true
	r.starts[track]++
	return r.live[track]
}

func (r *tapTimingRig) plan(stop captureplan.StopState, tracks ...captureplane.PulledCaptureTrack) {
	r.revision++
	r.plans.next <- capturePlanWatchPlan(r.t, r.authority, r.revision, r.now, stop, tracks...)
}

// awaitStart waits until the recorder has asked the SFU for every track since
// the last wait for it.
func (r *tapTimingRig) awaitStart(tracks ...captureplane.PulledCaptureTrack) {
	r.t.Helper()
	waitTapTest(r.t, r.done, "the recorder asked for the planned tracks", func() bool {
		r.mu.Lock()
		defer r.mu.Unlock()
		return !slices.ContainsFunc(tracks, func(track captureplane.PulledCaptureTrack) bool { return !r.asked[track.TrackReference.String()] })
	})
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, track := range tracks {
		delete(r.asked, track.TrackReference.String())
	}
}

// finish stops the Recording and reads back every stored packet.
func (r *tapTimingRig) finish(tracks ...captureplane.PulledCaptureTrack) map[string][]tapTimingPacket {
	r.t.Helper()
	time.Sleep(500 * time.Millisecond)
	r.plan(captureplan.StopStateRequested, tracks...)
	select {
	case err := <-r.done:
		if err != nil {
			r.t.Fatalf("capture ended with %v, want a clean stop", err)
		}
	case <-time.After(10 * time.Second):
		r.t.Fatal("capture did not stop")
	}
	origin := r.attempt.readyEvent.At
	if resumed := r.attempt.authority.CaptureReadyAt; resumed != nil {
		origin = *resumed
	}
	stored := map[string][]tapTimingPacket{}
	for _, bundle := range r.stored() {
		for _, fragment := range bundle.Fragments {
			rate := int64(90000)
			if fragment.Track.Codec == "opus" {
				rate = 48000
			}
			for _, packet := range fragment.Packets {
				sent := time.Unix(0, int64(binary.LittleEndian.Uint64(packet.Payload)))
				placed := time.Duration(int64(packet.Timestamp)*int64(time.Second)/rate) * time.Nanosecond
				stored[fragment.Track.TrackID] = append(stored[fragment.Track.TrackID], tapTimingPacket{
					sequence: binary.LittleEndian.Uint64(packet.Payload[8:]), sent: sent, late: placed - sent.Sub(origin),
				})
			}
		}
	}
	return stored
}

func (r *tapTimingRig) stored() []recordingbundle.Bundle {
	r.storage.mu.Lock()
	defer r.storage.mu.Unlock()
	bundles := make([]recordingbundle.Bundle, 0, len(r.storage.uploadHistory))
	for _, upload := range r.storage.uploadHistory {
		bundle, err := recordingbundle.Decrypt(r.storage.key, upload.Body)
		if err != nil {
			r.t.Fatal(err)
		}
		bundles = append(bundles, bundle)
	}
	return bundles
}

// tapTimingPacket is one stored packet: late is how much later than the truth
// the Recording plays it.
type tapTimingPacket struct {
	sequence uint64
	sent     time.Time
	late     time.Duration
}

// check fails when a track lost a packet or sits away from its true place.
func (r *tapTimingRig) check(stored map[string][]tapTimingPacket, tracks ...captureplane.PulledCaptureTrack) {
	r.t.Helper()
	for _, track := range tracks {
		name := track.TrackReference.String()
		packets := stored[name]
		if len(packets) != r.sent[name] {
			r.t.Errorf("%s: the Recording has %d of %d packets", name, len(packets), r.sent[name])
		}
		if len(packets) == 0 {
			continue
		}
		worst := slices.MaxFunc(packets, func(left, right tapTimingPacket) int { return int(left.late.Abs() - right.late.Abs()) })
		if worst.late.Abs() > tapTimingTolerance {
			r.t.Errorf("%s: packet %d plays %v from its true time, want within %v", name, worst.sequence, worst.late.Round(time.Millisecond), tapTimingTolerance)
		}
	}
}

func (r *tapTimingRig) run() { go func() { r.done <- r.attempt.Run(context.Background()) }() }
