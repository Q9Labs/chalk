package recorderworker

import (
	"encoding/binary"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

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
	// frozen is how long the sender's RTP clock has stood still.
	frozen time.Duration
	// stamp, when set, replaces the SFU's arrival stamp.
	stamp    func(time.Time) int64
	sequence uint64
	stop     chan struct{}
	stopped  chan struct{}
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
	publication := &tapTimingPublication{rig: r, track: track, stream: stream, ssrc: 7000 + stream, base: 0x9000_0000 * stream, rate: 48000, interval: 20 * time.Millisecond, burst: 1}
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
	p.resume()
	return p
}

// resume sends from now on, after a start or a pause.
func (p *tapTimingPublication) resume() {
	from := time.Now()
	p.stop, p.stopped = make(chan struct{}), make(chan struct{})
	go func() {
		defer close(p.stopped)
		for frame := 0; ; frame++ {
			due := from.Add(time.Duration(frame) * p.interval)
			select {
			case <-p.stop:
				return
			case <-time.After(time.Until(due)):
			}
			p.send(due)
		}
	}()
}

// send forwards one frame that the sender's clock stamped at instant. Its
// payload carries that instant, which is where the Recording must place it.
func (p *tapTimingPublication) send(instant time.Time) {
	timestamp := p.base + uint32((instant.Sub(p.startedAt)-p.frozen).Nanoseconds()*p.rate/int64(time.Second))
	arrival := time.Now().UnixNano()
	if p.stamp != nil {
		arrival = p.stamp(time.Now())
	}
	for range p.burst {
		p.sequence++
		payload := binary.LittleEndian.AppendUint64(make([]byte, 0, 1100), uint64(instant.UnixNano()))
		payload = binary.LittleEndian.AppendUint64(payload, p.sequence)
		if p.track.Kind == captureplane.TrackKindVideo {
			payload = payload[:1100]
		}
		media := &protocol.CaptureTapMedia{
			TapID: captureTapID, StreamID: p.stream, ExtendedSequence: p.sequence, Timestamp: timestamp, SSRC: p.ssrc,
			ArrivalUnixNano: arrival, PayloadType: 111, Payload: payload,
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
