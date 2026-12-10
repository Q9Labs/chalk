package recorderworker

import (
	"errors"
	"io"
	"net"
	"runtime"
	"testing"
	"time"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// TestLocalTapIdleReaderDoesNotEndTheAttemptBeforeTheTailDrains runs the
// attempt's real readers over a tap whose SFU dies while the microphone still
// has accepted frames queued and the camera is idle. The attempt loop is busy,
// so the camera's read deadline expires many times before the microphone's
// tail is handed over. The attempt stops at the first error event, so that
// error must come after every accepted microphone frame.
func TestLocalTapIdleReaderDoesNotEndTheAttemptBeforeTheTailDrains(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows does not always wake a blocked AF_UNIX read when the peer closes, and the tap runs only on Linux SFU hosts")
	}
	const count = 20
	mic := localTapGapBegins[1]
	peer, tap, camera, microphone := startLocalTapCameraAndMic(t, 34, count+8)
	for index := range count {
		if !tap.EnqueueMedia(&protocol.CaptureTapMedia{TapID: 34, StreamID: mic.StreamID, ExtendedSequence: uint64(index + 1), Timestamp: uint32(index) * 960,
			SSRC: mic.SSRC, ArrivalUnixNano: time.Now().UnixNano(), Flags: protocol.CaptureTapMediaMarker, PayloadType: mic.PayloadType, Payload: []byte{byte(index)}}) {
			t.Fatalf("microphone frame %d dropped", index)
		}
	}
	if err := tap.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
		t.Fatal(err)
	}
	waitLocalTapSocketDeath(t, peer)

	events := make(chan captureRuntimeEvent)
	_, stop, err := startCaptureReaders(t.Context(), peer, map[string]CaptureMediaTrack{"0": camera, "1": microphone}, 5*time.Millisecond, 0, events, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	for packets := 0; ; {
		// Slower than the camera's read deadline, as a loop writing a bundle is.
		time.Sleep(15 * time.Millisecond)
		var event captureRuntimeEvent
		select {
		case event = <-events:
		case <-time.After(5 * time.Second):
			t.Fatalf("no terminal event after %d of %d microphone frames", packets, count)
		}
		if event.err != nil {
			if packets != count || !errors.Is(event.err, io.EOF) {
				t.Fatalf("MID %s ended the attempt with %v after %d of %d accepted microphone frames", event.mid, event.err, packets, count)
			}
			return
		}
		if event.packet != nil {
			packets++
			releaseCaptureRTP(event.track, event.packet)
		}
	}
}

// waitLocalTapSocketDeath waits until the receiver has read the dead socket's
// last frame, so the readers start against a peer that already saw EOF.
func waitLocalTapSocketDeath(t *testing.T, peer *LocalTapPeer) {
	t.Helper()
	select {
	case <-peer.done:
	case <-time.After(5 * time.Second):
		t.Fatal("the receiver never saw the tap socket close")
	}
}
