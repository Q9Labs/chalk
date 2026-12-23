package recorderworker

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/pion/rtp"

	"github.com/q9labs/chalk/apps/api/internal/adapters/pion"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

// The first bytes of a VP8 keyframe of 16 by 16 pixels, and of a picture that refers to the one before it.
var (
	vp8Key   = []byte{0x10, 0x10, 0x00, 0x00, 0x9d, 0x01, 0x2a, 0x10, 0x00, 0x10, 0x00}
	vp8Delta = []byte{0x10, 0x11, 0x00, 0x00}
)

type roomTrack struct {
	CaptureMediaTrack
	kind captureplane.TrackKind
}

func (t *roomTrack) CaptureTrack() captureplane.PulledCaptureTrack {
	return captureplane.PulledCaptureTrack{CaptureTrack: captureplane.CaptureTrack{Kind: t.kind}, MID: "7"}
}
func (t *roomTrack) Codec() string { return "vp8" }

// holdInRoom is a hold in a room of 1,000 packets, video up to 900 of them, with what it asked for keyframes.
type holdInRoom struct {
	*captureHold
	microphone, camera *roomTrack
	asked              []captureplane.ProviderReference
	at                 time.Time
	sequence           uint16
}

func newHoldInRoom() *holdInRoom { return newHoldIn(sizedCaptureRoom(1_000 * heldMediaOverhead)) }

func newHoldIn(room *captureRoom) *holdInRoom {
	return &holdInRoom{captureHold: newCaptureHold(room), at: time.Now(), microphone: &roomTrack{kind: captureplane.TrackKindAudio}, camera: &roomTrack{kind: captureplane.TrackKindVideo}}
}

// send offers a packet, 20 ms after the last, and says whether the hold took it.
func (h *holdInRoom) send(t *testing.T, track *roomTrack, payload []byte) bool {
	t.Helper()
	h.at = h.at.Add(20 * time.Millisecond)
	h.sequence++
	event := captureRuntimeEvent{mid: "7", track: track, at: h.at, packet: &rtp.Packet{Header: rtp.Header{SequenceNumber: h.sequence}, Payload: payload}}
	h.keep(event)
	h.asked = append(h.asked, h.wantedKeyFrames(h.at)...)
	return len(h.waiting) > 0 && h.waiting[len(h.waiting)-1].sequence == h.sequence
}

func (h *holdInRoom) fillTo(packets int64) { h.add(packets*heldMediaOverhead - h.worker.bytes.Load()) }

// received is what the hold keeps of a track, and what it dropped of it since.
func (h *holdInRoom) received(track *roomTrack) (kept, dropped int) {
	for _, media := range h.waiting {
		if media.track == CaptureMediaTrack(track) {
			kept++
		}
	}
	if lost := h.dropped[track]; lost != nil {
		dropped = int(lost.packets)
	}
	return kept, dropped
}

func TestSoundIsLostOnlyOnceNoVideoIsHeld(t *testing.T) {
	hold := newHoldInRoom()
	for i := range 960 { // a stop: a picture's packet with every packet of sound, until the room is almost full
		hold.send(t, hold.camera, vp8Delta)
		if !hold.send(t, hold.microphone, nil) {
			t.Fatalf("sound packet %d was dropped while the hold had video", i)
		}
	}
	if pictures, lost := hold.received(hold.camera); pictures+lost != 960 || pictures > 60 {
		t.Fatalf("the hold has %d packets of video and dropped %d of 960, want its last for sound", pictures, lost)
	}
	for hold.send(t, hold.microphone, nil) {
	}
	if pictures, lost := hold.received(hold.camera); pictures != 0 || lost != 960 {
		t.Fatalf("sound was dropped while the hold had %d packets of video", pictures)
	}
	if sound, _ := hold.received(hold.microphone); sound < 990 || hold.worker.bytes.Load() != int64(sound)*heldMediaOverhead {
		t.Fatalf("the full room has %d packets of sound in %d bytes", sound, hold.worker.bytes.Load())
	}
}

func TestVideoIsGivenUpFromItsEnd(t *testing.T) {
	hold := newHoldInRoom()
	for range 3 {
		hold.send(t, hold.camera, vp8Delta)
		hold.send(t, hold.microphone, nil)
	}
	hold.giveUpVideo(2 * heldMediaOverhead)
	var left []uint16
	for _, media := range hold.waiting {
		left = append(left, media.sequence)
	}
	if !slices.Equal(left, []uint16{1, 2, 4, 6}) {
		t.Fatalf("the hold has packets %v, want the first picture and all the sound", left)
	}
	if hold.send(t, hold.camera, vp8Delta) || !hold.send(t, hold.camera, vp8Key) || hold.waiting[4].dropped != 3 {
		t.Fatal("video that was given up did not come back with a keyframe and the number of packets it lost")
	}
}

// Media the API has confirmed waits for the pieces before it to be saved, which fails when only the storage is away.
func TestConfirmedVideoMakesRoomForSoundToo(t *testing.T) {
	hold := newHoldInRoom()
	for range 300 {
		hold.send(t, hold.camera, vp8Delta)
		hold.send(t, hold.microphone, nil)
	}
	batches := hold.take(func(heldMedia) captureRuling { return captureKeep })
	if left := hold.worker.bytes.Load(); left < 600*heldMediaOverhead {
		t.Fatalf("the room counts %d bytes for 600 packets the API confirmed and nothing wrote", left)
	}
	for i := range 600 {
		if !hold.send(t, hold.microphone, nil) {
			t.Fatalf("sound packet %d was dropped while confirmed video was held", i)
		}
	}
	for _, batch := range batches {
		media, wrote := hold.begin(batch)
		for _, held := range media {
			if held.video() && held.sequence > 300 {
				t.Fatal("a newer picture was kept than one that was given up")
			}
		}
		wrote()
	}
	if left := int64(len(hold.waiting)) * heldMediaOverhead; hold.worker.bytes.Load() != left || hold.videos != 0 {
		t.Fatalf("the hold counts %d bytes and %d pictures, want %d and none", hold.worker.bytes.Load(), hold.videos, left)
	}
}

func TestVideoComesBackWithAKeyframe(t *testing.T) {
	hold := newHoldInRoom()
	hold.fillTo(900)
	for range 100 {
		hold.send(t, hold.camera, vp8Delta)
	}
	hold.fillTo(700)
	if hold.send(t, hold.camera, vp8Key) || len(hold.asked) != 0 {
		t.Fatal("video came back into a room it would fill again at once")
	}
	hold.fillTo(600)
	for range 120 { // 2.4 seconds
		if hold.send(t, hold.camera, vp8Delta) {
			t.Fatal("the recording got a picture that refers to one it does not have")
		}
	}
	if len(hold.asked) != 3 || hold.asked[0] != "7" {
		t.Fatalf("asked for keyframes %v in 2.4 seconds, want one a second for the track", hold.asked)
	}
	if !hold.send(t, hold.camera, vp8Key) || !hold.send(t, hold.camera, vp8Delta) {
		t.Fatal("video did not come back with a keyframe")
	}
	key, next := hold.waiting[0], hold.waiting[1]
	if key.dropped != 221 || next.dropped != 0 {
		t.Fatalf("the keyframe follows %d dropped packets and the next one %d, want 221 and none", key.dropped, next.dropped)
	}
}

func TestADroppedStretchLongerThanHalfTheSequenceNumbersKeepsTheOrder(t *testing.T) {
	var sequence rtpSequenceExtender
	sequence.Extend(100)
	sequence.skip(200_000)
	want := uint64(100 + 200_000 + 1)
	if got := sequence.Extend(uint16(want)); got != want {
		t.Fatalf("the packet after the gap is number %d, want %d", got, want)
	}
}

// Two captures of one worker: the first one's media fills the room of both, and no reader ever waits for room.
func TestTheCapturesOfAWorkerShareOneRoom(t *testing.T) {
	storage := &captureTestStorage{key: bytesOf(0x24)}
	worker, err := NewPionCaptureAttemptFactory(PionCaptureAttemptFactoryConfig{
		Signaling: &captureTestSignaling{}, Plans: &captureTestPlans{}, Keys: storage, Objects: storage, Bundles: storage, Lifecycle: &captureTestLifecycle{},
		NewPeer: func(config pion.Config) (CapturePeer, error) {
			return &captureTestPeer{epoch: config.CaptureEpoch}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	holdOfNewCapture := func() *captureHold {
		attempt, err := worker.NewCaptureAttempt(t.Context(), tapTestClaim(t, time.Now().UTC()))
		if err != nil {
			t.Fatal(err)
		}
		return newCaptureHold(attempt.(*PionCaptureAttempt).room)
	}
	first, second := holdOfNewCapture(), holdOfNewCapture()
	readers, ctx := make(chan captureRuntimeEvent), t.Context()
	go second.receive(ctx, readers, func(captureplane.ProviderReference) error { return nil })
	microphone := &roomTrack{kind: captureplane.TrackKindAudio}
	send := func() {
		t.Helper()
		sent, cancel := context.WithTimeout(ctx, time.Second)
		defer cancel()
		// The second packet is taken once the first is settled.
		for range 2 {
			if sendCaptureRuntimeEvent(sent, readers, captureRuntimeEvent{mid: "0", track: microphone, packet: &rtp.Packet{}}) != nil {
				t.Fatal("a reader waited for room")
			}
		}
	}
	first.add(worker.room.limit)
	send()
	if !second.empty() {
		t.Fatal("a capture held a packet although the worker's room is full")
	}
	first.close()
	send()
	if second.empty() {
		t.Fatal("a capture did not hold packets again once another had ended")
	}
}
