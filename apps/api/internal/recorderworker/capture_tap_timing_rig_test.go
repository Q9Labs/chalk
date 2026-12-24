package recorderworker

import (
	"context"
	"encoding/binary"
	"net"
	"path/filepath"
	"slices"
	"strings"
	"sync"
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
	lifecycle *captureTestLifecycle
	done      chan error

	mu     sync.Mutex
	writer *protocol.CaptureTapWriter
	asked  map[string]bool
	stream uint32
	sent   map[string]int
}

func startTapTimingRig(t *testing.T, config CaptureAttemptConfig) *tapTimingRig {
	t.Helper()
	rig := &tapTimingRig{
		t: t, path: filepath.Join(taptest.SocketDir(t, "taptiming"), "capture.sock"), now: time.Now().UTC(),
		plans: &tapTestPlans{next: make(chan captureplan.Plan, 8)}, storage: &captureTestStorage{key: bytesOf(0x24)}, lifecycle: &captureTestLifecycle{},
		done: make(chan error, 1), asked: map[string]bool{}, sent: map[string]int{},
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: rig.path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	go rig.serve(listener)
	factory, err := NewPionCaptureAttemptFactory(PionCaptureAttemptFactoryConfig{
		Signaling: &tapTestSignaling{}, Plans: rig.plans, Keys: rig.storage, Objects: rig.storage, Bundles: rig.storage, Lifecycle: rig.lifecycle,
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
		r.mu.Lock()
		for _, selector := range start.Tracks {
			r.asked[selector.Track] = true
		}
		r.mu.Unlock()
	}
}

func (r *tapTimingRig) plan(stop captureplan.StopState, tracks ...captureplane.PulledCaptureTrack) {
	r.revision++
	r.plans.next <- capturePlanWatchPlan(r.t, r.authority, r.revision, r.now, stop, tracks...)
}

// awaitStart waits until the recorder has asked the SFU for every track.
func (r *tapTimingRig) awaitStart(tracks ...captureplane.PulledCaptureTrack) {
	r.t.Helper()
	waitTapTest(r.t, r.done, "the recorder asked for the planned tracks", func() bool {
		r.mu.Lock()
		defer r.mu.Unlock()
		return !slices.ContainsFunc(tracks, func(track captureplane.PulledCaptureTrack) bool { return !r.asked[track.TrackReference.String()] })
	})
}

// tapTimingPublication is one publication on the scripted SFU. Its sender's
// clock starts at a random RTP timestamp and runs with the wall.
type tapTimingPublication struct {
	rig       *tapTimingRig
	track     captureplane.PulledCaptureTrack
	stream    uint32
	ssrc      uint32
	base      uint32
	rate      int64
	interval  time.Duration
	burst     int
	startedAt time.Time
	sequence  uint64
	stop      chan struct{}
	stopped   chan struct{}
}

// announce tells the recorder the publication exists, as the SFU does before
// its first packet.
func (r *tapTimingRig) announce(track captureplane.PulledCaptureTrack) *tapTimingPublication {
	r.t.Helper()
	selector, err := localTapSelector(track)
	if err != nil {
		r.t.Fatal(err)
	}
	r.mu.Lock()
	r.stream++
	stream, writer := r.stream, r.writer
	r.mu.Unlock()
	publication := &tapTimingPublication{rig: r, track: track, stream: stream, ssrc: 7000 + stream, base: 0x9000_0000 * stream, rate: 48000, interval: 20 * time.Millisecond, burst: 1, stop: make(chan struct{}), stopped: make(chan struct{})}
	codec := protocol.CaptureTapCodecOpus
	if track.Kind == captureplane.TrackKindVideo {
		// 30 pictures of 10 packets a second.
		codec, publication.rate, publication.interval, publication.burst = protocol.CaptureTapCodecVP8, 90000, time.Second/30, 10
	}
	frame, err := protocol.EncodeCaptureTapTrackBegin(protocol.CaptureTapTrackBegin{
		TapID: captureTapID, StreamID: stream, Owner: selector.Owner, Track: selector.Track, Codec: codec,
		Source: selector.Source, Kind: selector.Kind, Layer: selector.Layer, PayloadType: 111, ClockRate: uint32(publication.rate), SSRC: publication.ssrc,
	})
	if err != nil || !writer.EnqueueFrame(frame, true) {
		r.t.Fatalf("announce %s: %v", selector.Track, err)
	}
	return publication
}

func (p *tapTimingPublication) start() *tapTimingPublication {
	p.startedAt = time.Now()
	go func() {
		defer close(p.stopped)
		for frame := 0; ; frame++ {
			due := p.startedAt.Add(time.Duration(frame) * p.interval)
			select {
			case <-p.stop:
				return
			case <-time.After(time.Until(due)):
			}
			p.send(due)
		}
	}()
	return p
}

// send forwards one frame that the sender's clock stamped at instant. Its
// payload carries that instant, which is where the Recording must place it.
func (p *tapTimingPublication) send(instant time.Time) {
	timestamp := p.base + uint32(instant.Sub(p.startedAt).Nanoseconds()*p.rate/int64(time.Second))
	for range p.burst {
		p.sequence++
		payload := binary.LittleEndian.AppendUint64(make([]byte, 0, 1100), uint64(instant.UnixNano()))
		payload = binary.LittleEndian.AppendUint64(payload, p.sequence)
		if p.track.Kind == captureplane.TrackKindVideo {
			payload = payload[:1100]
		}
		media := &protocol.CaptureTapMedia{
			TapID: captureTapID, StreamID: p.stream, ExtendedSequence: p.sequence, Timestamp: timestamp, SSRC: p.ssrc,
			ArrivalUnixNano: time.Now().UnixNano(), PayloadType: 111, Payload: payload,
		}
		if !p.rig.writer.EnqueueMedia(media) {
			p.rig.t.Errorf("the scripted SFU could not send packet %d of %s", p.sequence, p.track.TrackReference)
			return
		}
	}
	p.rig.mu.Lock()
	p.rig.sent[p.track.TrackReference.String()] += p.burst
	p.rig.mu.Unlock()
}

func (p *tapTimingPublication) end() {
	close(p.stop)
	<-p.stopped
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
	if len(r.lifecycle.ready) != 1 {
		r.t.Fatalf("capture sent %d ready events, want 1", len(r.lifecycle.ready))
	}
	origin := r.lifecycle.ready[0].At
	stored := map[string][]tapTimingPacket{}
	for _, bundle := range r.bundles() {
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

func (r *tapTimingRig) bundles() []recordingbundle.Bundle {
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

// tapTimingTrack names a planned publication as "<person>-<source>".
func tapTimingTrack(t *testing.T, mid, name string) captureplane.PulledCaptureTrack {
	t.Helper()
	track := capturePlanWatchPulledTrack(t, mid, name)
	person, source, _ := strings.Cut(name, "-")
	track.OwnerReference = "owner-" + captureplane.ProviderReference(person)
	track.ParticipantID = captureTestID(t, map[string]string{
		"alice": "88888888-8888-4888-8888-888888888888", "bob": "99999999-9999-4999-8999-999999999999",
	}[person])
	switch source {
	case "camera":
		track.Source, track.Kind = captureplane.TrackSourceCamera, captureplane.TrackKindVideo
	case "screen":
		track.Source, track.Kind = captureplane.TrackSourceScreen, captureplane.TrackKindVideo
	}
	return track
}
