package recorderworker

import (
	"context"
	"errors"
	"io"
	"net"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

func TestLocalTapSequenceGapAccountingIsExplicit(t *testing.T) {
	path, server := startLocalTapTestServer(t)
	peer, err := NewLocalTapPeer(LocalTapPeerConfig{SocketPath: path, TapID: 31, TenantID: "tenant", EpisodeID: "episode", Epoch: 8, QueuePackets: 16})
	if err != nil {
		t.Fatal(err)
	}
	pulled := localTapTestTrack()
	if err := peer.RegisterTracks([]captureplane.PulledCaptureTrack{pulled}); err != nil {
		t.Fatal(err)
	}
	waitLocalTapControl(t, server, protocol.CaptureTapFrameStart)
	writer := waitLocalTapWriter(t, server)
	begin, err := protocol.EncodeCaptureTapTrackBegin(protocol.CaptureTapTrackBegin{TapID: 31, StreamID: 55, Owner: "owner", Track: "camera", Codec: protocol.CaptureTapCodecVP8, Source: protocol.CaptureTapSourceCamera, Kind: protocol.CaptureTapKindVideo, Layer: protocol.CaptureTapLayerHigh, PayloadType: 96, ClockRate: 90000, SSRC: 55})
	if err != nil {
		t.Fatal(err)
	}
	writer.EnqueueFrame(begin, true)
	payload := []byte{1, 2, 3}
	send := func(sequence uint64, dropped uint32) {
		t.Helper()
		if !writer.EnqueueMedia(&protocol.CaptureTapMedia{TapID: 31, StreamID: 55, ExtendedSequence: sequence, Timestamp: uint32(sequence * 3000), SSRC: 55, ArrivalUnixNano: time.Now().UnixNano(), PayloadType: 96, Payload: payload, DroppedSinceLast: dropped}) {
			t.Fatalf("sequence %d dropped", sequence)
		}
	}
	send(100, 0)
	send(101, 0)
	// Sequences 102 and 103 are absent and the producer reports exactly two drops.
	send(104, 2)
	// Sequences 105 and 106 are absent but the producer reports only one. The
	// sequence itself still exposes the true two-packet window and the mismatch
	// is an accounting error rather than silent loss.
	send(107, 1)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		stats := peer.Stats()
		if stats.SequenceGapPackets == 4 && stats.SequenceAccountingErrors == 1 && stats.SFUDropped == 3 {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("gap stats %+v", peer.Stats())
}

var localTapGapBegins = []protocol.CaptureTapTrackBegin{
	{StreamID: 1, Owner: "owner", Track: "camera", Codec: protocol.CaptureTapCodecVP8, Source: protocol.CaptureTapSourceCamera, Kind: protocol.CaptureTapKindVideo, Layer: protocol.CaptureTapLayerHigh, PayloadType: 96, ClockRate: 90000, SSRC: 1},
	{StreamID: 2, Owner: "owner", Track: "mic", Codec: protocol.CaptureTapCodecOpus, Source: protocol.CaptureTapSourceMicrophone, Kind: protocol.CaptureTapKindAudio, Layer: protocol.CaptureTapLayerAuto, PayloadType: 111, ClockRate: 48000, SSRC: 2},
}

// startLocalTapCameraAndMic binds a camera (MID 0) and a microphone (MID 1).
func startLocalTapCameraAndMic(t *testing.T, tapID uint32, queue int) (*LocalTapPeer, *protocol.CaptureTapWriter, CaptureMediaTrack, CaptureMediaTrack) {
	t.Helper()
	path, server := startLocalTapTestServer(t)
	peer, err := NewLocalTapPeer(LocalTapPeerConfig{SocketPath: path, TapID: tapID, TenantID: "tenant", EpisodeID: "episode", Epoch: 8, QueuePackets: queue})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = peer.Close() })
	mic := captureplane.PulledCaptureTrack{CaptureTrack: captureplane.CaptureTrack{OwnerReference: "owner", TrackReference: "mic", Source: captureplane.TrackSourceMicrophone,
		Kind: captureplane.TrackKindAudio, RequestedLayer: captureplane.TrackLayerAuto}, MID: "1"}
	if err := peer.RegisterTracks([]captureplane.PulledCaptureTrack{localTapTestTrack(), mic}); err != nil {
		t.Fatal(err)
	}
	waitLocalTapControl(t, server, protocol.CaptureTapFrameStart)
	writer := waitLocalTapWriter(t, server)
	for _, begin := range localTapGapBegins {
		begin.TapID = tapID
		frame, err := protocol.EncodeCaptureTapTrackBegin(begin)
		if err != nil {
			t.Fatal(err)
		}
		writer.EnqueueFrame(frame, true)
	}
	camera, err := waitLocalTapAnnounced(t, peer, "0")
	if err != nil {
		t.Fatal(err)
	}
	microphone, err := waitLocalTapAnnounced(t, peer, "1")
	if err != nil {
		t.Fatal(err)
	}
	return peer, writer, camera, microphone
}

// TestLocalTapSocketDeathRecordsTerminalGapAfterEveryAcknowledgedFrame pins the
// capture-gap contract for SFU death. Every frame the tap acknowledged before
// the socket died reaches a bundle on every track; the camera's EOF is held
// until the microphone's tail has been handed to the writer, because the
// attempt stops at the first EOF; and the outage is then recorded as the same
// terminal_read gap a WebRTC peer failure produces, after the last frame.
func TestLocalTapSocketDeathRecordsTerminalGapAfterEveryAcknowledgedFrame(t *testing.T) {
	const count = 20
	peer, tap, camera, mic := startLocalTapCameraAndMic(t, 32, count+8)
	for index := range count {
		for _, begin := range localTapGapBegins {
			if !tap.EnqueueMedia(&protocol.CaptureTapMedia{TapID: 32, StreamID: begin.StreamID, ExtendedSequence: uint64(index + 1), Timestamp: uint32(index) * begin.ClockRate / 50,
				SSRC: begin.SSRC, ArrivalUnixNano: time.Now().UnixNano(), Flags: protocol.CaptureTapMediaMarker, PayloadType: begin.PayloadType, Payload: []byte{byte(begin.StreamID), byte(index)}}) {
				t.Fatalf("stream %d frame %d dropped", begin.StreamID, index)
			}
		}
	}
	// The producer socket closing is exactly what the recorder sees when the SFU dies.
	if err := tap.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
		t.Fatal(err)
	}

	origin := time.UnixMilli(10_000).UTC()
	writer, storage := newCaptureTestWriter(t, origin)
	key := append([]byte(nil), storage.key...)
	writer.setOrigin(origin)
	for epoch, track := range []CaptureMediaTrack{camera, mic} {
		identity := track.CaptureTrack()
		writer.bindings[track.MID().String()] = identity
		writer.active[track.MID().String()] = recordingbundle.TrackIdentity{TrackID: identity.TrackReference.String(), Epoch: uint64(epoch + 1), MID: track.MID().String(), Codec: track.Codec(), Layer: identity.RequestedLayer.String()}
	}
	readTail := func(track CaptureMediaTrack) {
		t.Helper()
		for index := range count {
			_ = track.SetReadDeadline(time.Now().Add(2 * time.Second))
			packet, _, err := track.ReadRTP()
			if err != nil {
				t.Fatalf("MID %s tail frame %d: %v", track.MID(), index, err)
			}
			if err := writer.addPacket(context.Background(), holdMedia(captureRuntimeEvent{track: track, packet: packet, at: origin.Add(time.Duration(index*20) * time.Millisecond)})); err != nil {
				t.Fatal(err)
			}
			releaseCaptureRTP(track, packet)
		}
	}
	readTail(camera)
	_ = camera.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
	if _, _, err := camera.ReadRTP(); !isCaptureReadTimeout(err) {
		t.Fatalf("camera reported %v while the microphone tail was still queued", err)
	}
	readTail(mic)
	for _, track := range []CaptureMediaTrack{camera, mic} {
		_ = track.SetReadDeadline(time.Now().Add(2 * time.Second))
		if _, _, err := track.ReadRTP(); !errors.Is(err, io.EOF) {
			t.Fatalf("MID %s after drain: %v, want EOF", track.MID(), err)
		}
	}
	if peer.Error() == nil {
		t.Fatal("socket death must leave a peer error for the capture reader")
	}
	diedAt := origin.Add(time.Second)
	if err := writer.addTerminalGap(diedAt); err != nil {
		t.Fatal(err)
	}
	if err := writer.close(recordingbundle.CloseReasonFinalStop, diedAt); err != nil {
		t.Fatal(err)
	}
	packets := 0
	var terminal []recordingbundle.Gap
	for _, upload := range storage.uploadHistory {
		bundle, err := recordingbundle.Decrypt(key, upload.Body)
		if err != nil {
			t.Fatal(err)
		}
		for _, fragment := range bundle.Fragments {
			packets += len(fragment.Packets)

		}
		for _, gap := range bundle.Gaps {
			if gap.Terminal {
				terminal = append(terminal, gap)
			}
		}
	}
	if packets != 2*count {
		t.Fatalf("bundles hold %d of %d acknowledged frames", packets, 2*count)
	}
	if len(terminal) != 1 || terminal[0].Reason != "terminal_read" || terminal[0].StartMonotonicMilliseconds != (count-1)*20 || terminal[0].EndMonotonicMilliseconds != 1_000 {
		t.Fatalf("terminal gaps %+v, want one terminal_read gap from %d to 1000 ms", terminal, (count-1)*20)
	}
}

// TestLocalTapTrackEndLeavesTheTrackIdleUntilItsPublicationReturns pins what a
// publisher leaving looks like to the attempt. The attempt stops at the first
// EOF, so a TrackEnd must not be one: the track goes quiet, as a Pion track
// does, and the same track binds again when the publication comes back.
func TestLocalTapTrackEndLeavesTheTrackIdleUntilItsPublicationReturns(t *testing.T) {
	peer, tap, camera, _ := startLocalTapCameraAndMic(t, 33, 8)
	defer tap.Close()
	end, err := protocol.EncodeCaptureTapTrackEnd(protocol.CaptureTapTrackEnd{TapID: 33, StreamID: 1, Reason: protocol.CaptureTapTrackEndPublicationClosed})
	if err != nil {
		t.Fatal(err)
	}
	tap.EnqueueFrame(end, true)
	_ = camera.SetReadDeadline(time.Now().Add(100 * time.Millisecond))
	if _, _, err := camera.ReadRTP(); !isCaptureReadTimeout(err) || peer.Error() != nil {
		t.Fatalf("ended camera read %v, peer error %v; want a read timeout on a healthy peer", err, peer.Error())
	}
	if tap.EnqueueMedia(&protocol.CaptureTapMedia{TapID: 33, StreamID: 1, ExtendedSequence: 9, SSRC: 1, PayloadType: 96, Payload: []byte{9}}) {
		_ = camera.SetReadDeadline(time.Now().Add(100 * time.Millisecond))
		if packet, _, err := camera.ReadRTP(); err == nil {
			t.Fatalf("ended stream still delivered %+v", packet.Header)
		}
	}
	begin := localTapGapBegins[0]
	begin.TapID, begin.StreamID = 33, 7
	frame, err := protocol.EncodeCaptureTapTrackBegin(begin)
	if err != nil {
		t.Fatal(err)
	}
	tap.EnqueueFrame(frame, true)
	if !tap.EnqueueMedia(&protocol.CaptureTapMedia{TapID: 33, StreamID: 7, ExtendedSequence: 1, SSRC: 1, PayloadType: 96, Payload: []byte{1}}) {
		t.Fatal("returning camera frame dropped")
	}
	_ = camera.SetReadDeadline(time.Now().Add(2 * time.Second))
	if packet, _, err := camera.ReadRTP(); err != nil || packet.Payload[0] != 1 {
		t.Fatalf("returning camera read %v", err)
	}
}

// waitLocalTapAnnounced returns mid's track once the SFU announced it, which is
// before it sends anything.
func waitLocalTapAnnounced(t *testing.T, peer *LocalTapPeer, mid captureplane.ProviderReference) (CaptureMediaTrack, error) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
		peer.mu.Lock()
		track := peer.byMID[mid.String()]
		peer.mu.Unlock()
		if track != nil && track.Codec() != "" {
			return track, nil
		}
	}
	return nil, errors.New("the track was never announced")
}
