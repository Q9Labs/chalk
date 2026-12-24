package media

import (
	"math"
	"sync"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// captureTapFollowRig is a simulcast camera with an "h" and an "l" layer and
// an auto tap stream on it. Packets carry their layer in the last payload byte.
type captureTapFollowRig struct {
	*captureTapOrderRig
	pub  *publication
	high *captureTapFollowLayer
	low  *captureTapFollowLayer
}

type captureTapFollowLayer struct {
	ingress   *ingressLayer
	sequence  uint64
	pictureID uint16
	tag       byte
}

type captureTapFollowFrame struct {
	media     protocol.CaptureTapMedia
	tag       byte
	keyframe  bool
	pictureID uint16
}

func newCaptureTapFollowRig(t *testing.T) *captureTapFollowRig {
	t.Helper()
	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	authority := &sourceAuthority{}
	authority.window.Store(&leaseWindow{since: 0, until: math.MaxInt64})
	pub := &publication{session: &Session{id: "owner", pc: pc}, name: "camera", source: "camera", kind: webrtc.RTPCodecTypeVideo, authority: authority}
	rig := &captureTapFollowRig{
		captureTapOrderRig: newCaptureTapOrderRig(t, 0), pub: pub,
		high: &captureTapFollowLayer{ingress: &ingressLayer{index: 0, rid: "h", ssrc: 100, clockRate: 90000, idleAfter: layerIdleAfter}, sequence: 90_000, pictureID: 20_000, tag: 'h'},
		low:  &captureTapFollowLayer{ingress: &ingressLayer{index: 1, rid: "l", ssrc: 200, clockRate: 90000, idleAfter: layerIdleAfter}, sequence: 5_000, pictureID: 300, tag: 'l'},
	}
	// The publication registers before its first RID arrives, so TrackBegin names no SSRC.
	rig.registration.addTracks([]protocol.CaptureTapTrackSelector{{Owner: "owner", Track: "camera", Source: protocol.CaptureTapSourceCamera, Kind: protocol.CaptureTapKindVideo, Layer: protocol.CaptureTapLayerAuto}})
	rig.registration.attach(pub)
	pub.layers[0].Store(rig.high.ingress)
	pub.layers[1].Store(rig.low.ingress)
	return rig
}

// send delivers one single-packet VP8 frame of layer at arrival, as ingress does.
func (r *captureTapFollowRig) send(layer *captureTapFollowLayer, arrival int64, keyframe bool) {
	layer.sequence++
	layer.pictureID = (layer.pictureID + 1) & 0x7fff
	header := byte(vp8InterFrame)
	if keyframe {
		header = 0
	}
	payload := []byte{vp8ExtendedBit | vp8StartBit, vp8PictureBit, vp8LongIDBit | byte(layer.pictureID>>8), byte(layer.pictureID), header, layer.tag}
	vp8, _ := parseVP8(payload)
	layer.ingress.lastRTP.Store(arrival)
	packet := &rtpPacket{extSeq: layer.sequence, timestamp: uint32(layer.sequence * 3000), marker: true, payload: payload, arrival: arrival, vp8: vp8, hasVP8: true}
	r.pub.forwardTapStreams(layer.ingress, packet, &rtp.Header{PayloadType: 96})
}

// frames stops the tap and returns every media frame the recorder read before
// its TrackEnd. Reading up to TrackEnd, rather than closing the writer, keeps a
// slow reader under load from losing the tail to the writer's close timeout.
func (r *captureTapFollowRig) frames(t *testing.T) []captureTapFollowFrame {
	t.Helper()
	r.registration.close(true)
	defer func() { _ = r.writer.Close() }()
	timeout := time.After(10 * time.Second)
	var frames []captureTapFollowFrame
	for {
		var frame captureTapOrderFrame
		select {
		case frame = <-r.captureTapOrderRig.frames:
		case <-timeout:
			t.Fatalf("no TrackEnd after %d media frames", len(frames))
		}
		switch frame.frameType {
		case protocol.CaptureTapFrameTrackEnd:
			return frames
		case protocol.CaptureTapFrameMedia:
			media, err := protocol.DecodeCaptureTapMedia(frame.payload)
			if err != nil {
				t.Fatal(err)
			}
			vp8, _ := parseVP8(media.Payload)
			frames = append(frames, captureTapFollowFrame{media: media, tag: media.Payload[len(media.Payload)-1], keyframe: vp8.keyframe, pictureID: vp8.pictureID})
		}
	}
}

// checkContinuous proves the recorder reads one stream: one SSRC, consecutive
// sequence numbers and picture IDs, advancing timestamps, and every change of
// layer on a keyframe of the new layer. It returns the layers in the order the
// stream forwarded them.
func checkContinuous(t *testing.T, frames []captureTapFollowFrame) []byte {
	t.Helper()
	if len(frames) == 0 {
		t.Fatal("the auto tap forwarded no video")
	}
	if !frames[0].keyframe {
		t.Fatalf("the stream starts on a delta frame of layer %c", frames[0].tag)
	}
	runs := []byte{frames[0].tag}
	for index := 1; index < len(frames); index++ {
		previous, frame := frames[index-1], frames[index]
		// Writer backpressure may refuse frames; the next one reports them, and
		// the frames between, keyframes included, are gone from this check.
		dropped := uint64(frame.media.DroppedSinceLast)
		switch {
		case frame.media.SSRC != previous.media.SSRC:
			t.Fatalf("frame %d changed SSRC %d -> %d", index, previous.media.SSRC, frame.media.SSRC)
		case frame.media.ExtendedSequence != previous.media.ExtendedSequence+1+dropped:
			t.Fatalf("frame %d sequence %d after %d with %d dropped", index, frame.media.ExtendedSequence, previous.media.ExtendedSequence, dropped)
		case int32(frame.media.Timestamp-previous.media.Timestamp) <= 0:
			t.Fatalf("frame %d timestamp %d after %d", index, frame.media.Timestamp, previous.media.Timestamp)
		case dropped != 0:
		case frame.pictureID != (previous.pictureID+1)&0x7fff:
			t.Fatalf("frame %d picture ID %d after %d", index, frame.pictureID, previous.pictureID)
		case frame.tag != previous.tag && !frame.keyframe:
			t.Fatalf("frame %d switched %c -> %c on a delta frame", index, previous.tag, frame.tag)
		}
		if frame.tag != previous.tag {
			runs = append(runs, frame.tag)
		}
	}
	return runs
}

// TestCaptureTapAutoRecordsASenderWithOnlyItsLowLayer is a constrained sender
// that publishes only "l". The auto tap records it, as WebRTC capture would.
func TestCaptureTapAutoRecordsASenderWithOnlyItsLowLayer(t *testing.T) {
	rig := newCaptureTapFollowRig(t)
	now := int64(time.Hour)
	for index := range 10 {
		now += int64(20 * time.Millisecond)
		rig.send(rig.low, now, index == 0)
	}
	frames := rig.frames(t)
	if runs := string(checkContinuous(t, frames)); runs != "l" || len(frames) != 10 {
		t.Fatalf("the tap forwarded %d frames of layers %q, want 10 of l", len(frames), runs)
	}
}

// TestCaptureTapAutoFollowsTheBestActiveLayer is a sender that publishes only
// "l", then brings "h" back, then loses it again. The auto tap records "l"
// while it is all there is, moves to "h" at its first keyframe after asking
// for one, and falls back to "l" at a keyframe once "h" goes idle.
func TestCaptureTapAutoFollowsTheBestActiveLayer(t *testing.T) {
	rig := newCaptureTapFollowRig(t)
	ms := int64(time.Millisecond)
	now := int64(time.Hour)
	tick := func() int64 { now += 20 * ms; return now }

	rig.send(rig.low, tick(), false) // no keyframe yet: nothing to start on
	for index := range 10 {
		rig.send(rig.low, tick(), index == 0)
	}
	rig.high.ingress.lastAsked.Store(0)
	for range 3 { // "h" resumes on delta frames: keep recording "l" and ask "h" for a keyframe
		rig.send(rig.high, tick(), false)
		rig.send(rig.low, tick(), false)
	}
	if rig.high.ingress.keyframeRequests.Load() == 0 {
		t.Fatal("the tap never asked the returning h layer for a keyframe")
	}
	rig.send(rig.high, tick(), true)
	for range 5 {
		rig.send(rig.low, tick(), false)
		rig.send(rig.high, tick(), false)
	}
	now += int64(2 * layerIdleAfter) // "h" pauses
	rig.low.ingress.lastAsked.Store(0)
	rig.send(rig.low, tick(), false)
	if rig.low.ingress.keyframeRequests.Load() == 0 {
		t.Fatal("the tap never asked the l layer for a keyframe when h went idle")
	}
	for index := range 5 {
		rig.send(rig.low, tick(), index == 0)
	}

	frames := rig.frames(t)
	if runs := string(checkContinuous(t, frames)); runs != "lhl" {
		t.Fatalf("the tap forwarded layers %q, want l, then h, then l", runs)
	}
	if want := 10 + 3 + 1 + 5 + 5; len(frames) != want {
		t.Fatalf("the tap forwarded %d frames, want %d", len(frames), want)
	}
}

// TestCaptureTapAutoNeverInterleavesConcurrentLayers feeds both layers from
// their own readers at once, as ingress does. The stream may start on "l" but
// moves to "h" once, at a keyframe, and never forwards "l" again.
func TestCaptureTapAutoNeverInterleavesConcurrentLayers(t *testing.T) {
	for range 20 {
		rig := newCaptureTapFollowRig(t)
		var wg sync.WaitGroup
		for _, layer := range []*captureTapFollowLayer{rig.low, rig.high} {
			wg.Go(func() {
				for index := range 200 {
					rig.send(layer, monotonic(), index%20 == 0)
					// Yield to the recorder, so the writer never has to refuse the tail.
					time.Sleep(20 * time.Microsecond)
				}
			})
		}
		wg.Wait()
		runs := string(checkContinuous(t, rig.frames(t)))
		if dropped := rig.writer.Stats().Dropped; dropped != 0 {
			t.Fatalf("the writer refused %d frames, so the stream's tail is unknown", dropped)
		}
		if runs != "h" && runs != "lh" {
			t.Fatalf("the tap forwarded layers %q, want h, or l then h", runs)
		}
	}
}

// TestCaptureTapClockStaysTrueOverLongMutes mutes a microphone for three minutes
// twenty times. Its RTP clock stands still each time, and the tap's timestamps
// must still match the arrival times an hour later.
func TestCaptureTapClockStaysTrueOverLongMutes(t *testing.T) {
	const (
		mute   = 3*time.Minute + 7*time.Millisecond + 333
		packet = 20 * time.Millisecond
	)
	pub := &publication{name: "microphone", source: "microphone", kind: webrtc.RTPCodecTypeAudio}
	layer := &ingressLayer{ssrc: 9, clockRate: 48000}
	follow := &captureTapFollow{ssrc: 9}
	arrival, first, firstTimestamp := int64(time.Hour), int64(0), uint32(0)
	sequence := uint64(0)
	for range 20 {
		for range 50 {
			sequence++
			arrival += int64(packet)
			var media protocol.CaptureTapMedia
			if !follow.route(pub, layer, &rtpPacket{extSeq: sequence, timestamp: uint32(sequence * 960), payload: []byte{1}, arrival: arrival}, &media) {
				t.Fatalf("the tap refused packet %d", sequence)
			}
			if first == 0 {
				first, firstTimestamp = arrival, media.Timestamp
			}
			if media.ExtendedSequence != sequence {
				t.Fatalf("packet %d went out as %d", sequence, media.ExtendedSequence)
			}
			clock := time.Duration(media.Timestamp-firstTimestamp) * time.Second / 48000
			if off := clock - time.Duration(arrival-first); off.Abs() > time.Millisecond {
				t.Fatalf("after %v the tap's clock is %v off", time.Duration(arrival-first), off)
			}
		}
		arrival += int64(mute)
		pub.resumes.Add(1)
	}
}
