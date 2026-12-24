package recorderworker

import (
	"bufio"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// When storage stalls for longer than the queue holds, the packets it loses are
// counted in the log and leave a hole in the stored sequence numbers, which is
// what the decoder reports as the track's packet_loss gap.
func TestTapQueueLossShowsInTheLogAndInTheRecording(t *testing.T) {
	log := captureTestLog(t)
	rig, alice, aliceSends := startTapTimingCall(t)
	screen := tapTimingTrack(t, "1", "bob-screen")
	rig.plan(captureplan.StopStateRunning, alice, screen)
	rig.awaitStart(screen)
	screenSends := rig.announce(screen).start()
	time.Sleep(500 * time.Millisecond)

	// The other classes of this worker have filled the room that held media shares,
	// so the readers stop while the next bundle to close waits for storage.
	room := rig.attempt.room
	room.bytes.Add(room.limit)
	bob := tapTimingTrack(t, "2", "bob-microphone")
	rig.bundles.stall.Store(int64(6 * time.Second))
	rig.plan(captureplan.StopStateRunning, alice, screen, bob)
	rig.awaitStart(bob)
	bobSends := rig.announce(bob).start()
	time.Sleep(6 * time.Second)
	room.bytes.Add(-room.limit)
	time.Sleep(time.Second)
	aliceSends.end()
	screenSends.end()
	bobSends.end()
	stored := rig.finish(alice, screen, bob)
	rig.check(stored, alice, bob)

	name := screen.TrackReference.String()
	lost := rig.sent[name] - len(stored[name])
	if lost < 100 {
		t.Fatalf("a six second stall lost %d packets, so this test shows nothing", lost)
	}
	logged := 0
	for lines := bufio.NewScanner(strings.NewReader(log.String())); lines.Scan(); {
		var line struct {
			Event   string `json:"event"`
			MID     string `json:"mid"`
			Dropped int    `json:"recorder_dropped"`
		}
		if json.Unmarshal(lines.Bytes(), &line) == nil && line.Event == "recording.capture_tap_lost_packets" {
			logged += line.Dropped
		}
	}
	missing := 0
	var previous uint64
	for _, bundle := range rig.stored() {
		for _, fragment := range bundle.Fragments {
			if fragment.Track.TrackID != name {
				continue
			}
			for _, packet := range fragment.Packets {
				if previous != 0 {
					missing += int(packet.ExtendedSequenceNumber - previous - 1)
				}
				previous = packet.ExtendedSequenceNumber
			}
		}
	}
	if logged != lost || missing != lost {
		t.Fatalf("%d packets were lost, the log counts %d and the stored sequence misses %d", lost, logged, missing)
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
