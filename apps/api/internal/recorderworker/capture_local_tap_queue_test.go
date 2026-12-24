package recorderworker

import (
	"bufio"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// The captureHold takes media without making a reader wait, so the queue fills only when the reader itself stands
// still. The packets it loses then are counted in the log and stay missing in the sequence numbers that go into the
// Recording, which is what the decoder reports as the track's packet_loss gap.
func TestTapQueueLossShowsInTheLogAndInTheSequence(t *testing.T) {
	log := captureTestLog(t)
	peer := &LocalTapPeer{pool: newLocalTapPacketPool()}
	track, err := peer.newTrack(localTapTestTrack())
	if err != nil {
		t.Fatal(err)
	}
	const lost = 500
	start := time.Now()
	// send hands over one packet every 5 ms of the call.
	send := func(from, count int) {
		for index := from; index < from+count; index++ {
			at := start.Add(time.Duration(index) * 5 * time.Millisecond)
			track.accept(protocol.CaptureTapMedia{ExtendedSequence: uint64(index), ArrivalUnixNano: at.UnixNano(), Payload: make([]byte, 120)}, at)
		}
	}
	read := func(count int) (last uint16) {
		for range count {
			packet, _, err := track.ReadRTP()
			if err != nil {
				t.Fatal(err)
			}
			last = packet.SequenceNumber
			track.ReleaseRTP(packet)
		}
		return last
	}
	send(1, localTapQueuePackets+lost)
	before := read(localTapQueuePackets)
	send(localTapQueuePackets+lost+1, 1)
	if after := read(1); int(after-before)-1 != lost {
		t.Fatalf("the sequence misses %d packets, want %d", int(after-before)-1, lost)
	}
	track.reportLoss()
	logged := 0
	for lines := bufio.NewScanner(strings.NewReader(log.String())); lines.Scan(); {
		var line struct {
			Event   string `json:"event"`
			Dropped int    `json:"recorder_dropped"`
		}
		if json.Unmarshal(lines.Bytes(), &line) == nil && line.Event == "recording.capture_tap_lost_packets" {
			logged += line.Dropped
		}
	}
	if logged != lost {
		t.Fatalf("the log counts %d lost packets, want %d", logged, lost)
	}
}

// One stalled class may not take the memory of the others, and its pictures may
// not take the room its sound needs.
func TestTapQueueBoundsAClassAndKeepsRoomForSound(t *testing.T) {
	peer := &LocalTapPeer{pool: newLocalTapPacketPool()}
	track := func(source captureplane.TrackSource, kind captureplane.TrackKind) *localTapTrack {
		pulled := localTapTestTrack()
		pulled.Source, pulled.Kind = source, kind
		created, err := peer.newTrack(pulled)
		if err != nil {
			t.Fatal(err)
		}
		return created
	}
	picture := make([]byte, protocol.CaptureTapMaxRTPPayload)
	for range 10 {
		camera := track(captureplane.TrackSourceCamera, captureplane.TrackKindVideo)
		for camera.enqueue(protocol.CaptureTapMedia{Payload: picture}, time.Now()) {
		}
	}
	if queued := peer.queuedBytes.Load(); queued > localTapQueueBytes-localTapSoundReserve {
		t.Fatalf("pictures alone queue %d bytes, want at most %d", queued, localTapQueueBytes-localTapSoundReserve)
	}
	microphone := track(captureplane.TrackSourceMicrophone, captureplane.TrackKindAudio)
	for index := range localTapQueuePackets {
		if !microphone.enqueue(protocol.CaptureTapMedia{Payload: make([]byte, 120)}, time.Now()) {
			t.Fatalf("sound packet %d found no room beside stalled pictures", index)
		}
	}
	for range localTapQueuePackets {
		packet, _, err := microphone.ReadRTP()
		if err != nil {
			t.Fatal(err)
		}
		microphone.ReleaseRTP(packet)
	}
	if queued := peer.queuedBytes.Load(); queued > localTapQueueBytes-localTapSoundReserve {
		t.Fatalf("%d bytes still count as queued after the sound was read", queued)
	}
}

// A track that leaves the plan with unread packets, such as a screen share that
// stops while storage is slow, gives their room back.
func TestTapQueueForgetsWhatAReleasedTrackHeld(t *testing.T) {
	peer := &LocalTapPeer{pool: newLocalTapPacketPool(), byMID: map[string]*localTapTrack{}}
	screen, err := peer.newTrack(localTapTestTrack())
	if err != nil {
		t.Fatal(err)
	}
	picture := protocol.CaptureTapMedia{Payload: make([]byte, protocol.CaptureTapMaxRTPPayload)}
	for range 400 {
		if !screen.enqueue(picture, time.Now()) {
			t.Fatal("the queue refused a packet before its limit")
		}
	}
	peer.forgetLocked(localTapStreamKey{owner: "owner", track: "camera"}, screen)
	// The peer read goroutine may already hold the track for one more packet.
	screen.enqueue(picture, time.Now())
	if queued := peer.queuedBytes.Load(); queued != 0 {
		t.Fatalf("%d bytes of a released track still count as queued", queued)
	}
}
