package recorderworker

import (
	"testing"
	"time"

	"github.com/pion/rtcp"
	"github.com/pion/rtp"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

// A class that only shares a screen stops taking its pictures at the line for video, and then has nothing to receive that
// would make it give up those it holds.
func TestOneRecordingsVideoMakesRoomForAnothersSound(t *testing.T) {
	screen := newHoldInRoom()
	speech := newHoldIn(screen.worker)
	for range 1_000 {
		screen.send(t, screen.camera, vp8Delta)
	}
	for i := range 900 {
		if !speech.send(t, speech.microphone, nil) {
			pictures, _ := screen.received(screen.camera)
			t.Fatalf("sound packet %d was dropped while another recording held %d packets of video", i, pictures)
		}
	}
	if used := screen.worker.bytes.Load(); used >= screen.worker.limit+heldMediaOverhead {
		t.Fatalf("the recordings hold %d bytes in a room of %d", used, screen.worker.limit)
	}
}

func TestSenderReportsAreHeldOnlyWhileThereIsRoom(t *testing.T) {
	hold := newHoldInRoom()
	hold.fillTo(1_000)
	hold.keep(captureRuntimeEvent{mid: "7", track: hold.microphone, report: &rtcp.SenderReport{}, at: time.Now()})
	if held := hold.worker.bytes.Load(); held > hold.worker.limit {
		t.Fatalf("a report was held in a full room: %d of %d bytes", held, hold.worker.limit)
	}
}

// A shared screen that does not change sends nothing, so the picture it lost must be asked for without it.
func TestAQuietScreenIsAskedForWhenThereIsRoom(t *testing.T) {
	t.Parallel()
	hold := newHoldInRoom()
	hold.fillTo(1_000)
	readers, asked := make(chan captureRuntimeEvent), make(chan captureplane.ProviderReference, 10)
	go hold.receive(t.Context(), readers, func(mid captureplane.ProviderReference) error { asked <- mid; return nil })
	screen := captureRuntimeEvent{mid: "7", track: hold.camera, packet: &rtp.Packet{Payload: vp8Delta}, at: time.Now()}
	readers <- screen
	select {
	case <-asked:
		t.Fatal("a picture was asked for that there is no room for")
	case <-time.After(1_500 * time.Millisecond):
	}
	hold.add(-900 * heldMediaOverhead)
	select {
	case mid := <-asked:
		if mid != "7" {
			t.Fatalf("a picture was asked for on MID %s", mid)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the lost picture of a screen that does not change was never asked for")
	}
	// A track that has ended does not answer, and its MID may belong to another by then.
	time.Sleep(4 * time.Second)
	if len(asked) != captureUnansweredRequests-1 {
		t.Fatalf("a track that sends nothing was asked %d times more, want %d", len(asked), captureUnansweredRequests-1)
	}
}
