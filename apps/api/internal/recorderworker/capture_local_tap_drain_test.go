package recorderworker

import (
	"errors"
	"io"
	"net"
	"runtime"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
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
	_, stop, err := startCaptureReaders(t.Context(), peer, map[string]CaptureMediaTrack{"0": camera, "1": microphone}, 5*time.Millisecond, 0, events)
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

// A camera that never sent anything waits for its first packet on a goroutine of
// its own, and that wait ends the attempt just as a reader's EOF does.
func TestLocalTapSilentTrackDoesNotEndTheAttemptBeforeTheTailDrains(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows does not always wake a blocked AF_UNIX read when the peer closes, and the tap runs only on Linux SFU hosts")
	}
	const count = 5
	camera, mic := localTapTestTrack(), localTapGapBegins[1]
	path, server := startLocalTapTestServer(t)
	peer, err := NewLocalTapPeer(LocalTapPeerConfig{SocketPath: path, TapID: 35, TenantID: "tenant", EpisodeID: "episode", Epoch: 8, QueuePackets: count + 8})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = peer.Close() })
	speaker := captureplane.PulledCaptureTrack{CaptureTrack: captureplane.CaptureTrack{OwnerReference: "owner", TrackReference: "mic", Source: captureplane.TrackSourceMicrophone,
		Kind: captureplane.TrackKindAudio, RequestedLayer: captureplane.TrackLayerAuto}, MID: "1"}
	if err := peer.RegisterTracks([]captureplane.PulledCaptureTrack{camera, speaker}); err != nil {
		t.Fatal(err)
	}
	waitLocalTapControl(t, server, protocol.CaptureTapFrameStart)
	tap := waitLocalTapWriter(t, server)
	mic.TapID = 35
	frame, err := protocol.EncodeCaptureTapTrackBegin(mic)
	if err != nil {
		t.Fatal(err)
	}
	tap.EnqueueFrame(frame, true)
	for index := range count {
		if !tap.EnqueueMedia(&protocol.CaptureTapMedia{TapID: 35, StreamID: mic.StreamID, ExtendedSequence: uint64(index + 1), Timestamp: uint32(index) * 960,
			SSRC: mic.SSRC, ArrivalUnixNano: time.Now().UnixNano(), Flags: protocol.CaptureTapMediaMarker, PayloadType: mic.PayloadType, Payload: []byte{byte(index)}}) {
			t.Fatalf("microphone frame %d dropped", index)
		}
	}
	microphone, err := peer.WaitForTrack(t.Context(), speaker.MID)
	if err != nil {
		t.Fatal(err)
	}
	silent := make(chan error, 1)
	go func() {
		_, err := peer.WaitForTrack(t.Context(), camera.MID)
		silent <- err
	}()
	if err := tap.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
		t.Fatal(err)
	}
	waitLocalTapSocketDeath(t, peer)

	for index := range count {
		select {
		case err := <-silent:
			t.Fatalf("the silent camera ended the attempt with %v after %d of %d accepted microphone frames", err, index, count)
		case <-time.After(15 * time.Millisecond):
		}
		packet, _, err := microphone.ReadRTP()
		if err != nil {
			t.Fatal(err)
		}
		releaseCaptureRTP(microphone, packet)
	}
	select {
	case err := <-silent:
		if !errors.Is(err, io.EOF) {
			t.Fatalf("the silent camera's wait ended with %v, want EOF", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the silent camera never saw the dead socket")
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
