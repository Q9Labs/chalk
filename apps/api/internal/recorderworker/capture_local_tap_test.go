package recorderworker

import (
	"bytes"
	"errors"
	"io"
	"net"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
	"github.com/q9labs/chalk/features/media/sfu/protocol/taptest"
)

type localTapTestServer struct {
	controls chan capturedTapControl
	ready    chan *protocol.CaptureTapWriter
}

type capturedTapControl struct {
	frameType byte
	start     protocol.CaptureTapStart
	keyframe  protocol.CaptureTapKeyframeRequest
	stop      protocol.CaptureTapStop
}

func startLocalTapTestServer(t *testing.T) (string, *localTapTestServer) {
	t.Helper()
	dir := taptest.SocketDir(t, "localtap")
	path := filepath.Join(dir, "tap.sock")
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	server := &localTapTestServer{controls: make(chan capturedTapControl, 8), ready: make(chan *protocol.CaptureTapWriter, 1)}
	accepted := make(chan *net.UnixConn, 1)
	go func() {
		conn, err := listener.AcceptUnix()
		if err == nil {
			accepted <- conn
		}
	}()
	go func() {
		conn := <-accepted
		writer, err := protocol.NewCaptureTapWriter(conn, protocol.CaptureTapWriterConfig{RingSlots: 64, SlotBytes: protocol.CaptureTapMaxFrameBytes, FlushInterval: time.Millisecond, FlushFrames: 16, FlushBytes: 64 << 10, CloseFlushTimeout: 100 * time.Millisecond})
		if err == nil {
			server.ready <- writer
		}
		reader := protocol.NewCaptureTapFrameReader(conn)
		for {
			frameType, payload, err := reader.Read()
			if err != nil {
				return
			}
			control := capturedTapControl{frameType: frameType}
			switch frameType {
			case protocol.CaptureTapFrameStart:
				control.start, _ = protocol.DecodeCaptureTapStart(payload)
			case protocol.CaptureTapFrameKeyframe:
				control.keyframe, _ = protocol.DecodeCaptureTapKeyframeRequest(payload)
			case protocol.CaptureTapFrameStop:
				control.stop, _ = protocol.DecodeCaptureTapStop(payload)
			}
			server.controls <- control
		}
	}()
	return path, server
}

func localTapTestTrack() captureplane.PulledCaptureTrack {
	return captureplane.PulledCaptureTrack{
		CaptureTrack: captureplane.CaptureTrack{
			OwnerReference: "owner", TrackReference: "camera", Source: captureplane.TrackSourceCamera,
			Kind: captureplane.TrackKindVideo, RequestedLayer: captureplane.TrackLayerHigh,
		},
		MID: "0",
	}
}

func waitLocalTapControl(t *testing.T, server *localTapTestServer, frameType byte) capturedTapControl {
	t.Helper()
	deadline := time.After(2 * time.Second)
	for {
		select {
		case control := <-server.controls:
			if control.frameType == frameType {
				return control
			}
		case <-deadline:
			t.Fatalf("no control frame %d", frameType)
		}
	}
}

func waitLocalTapWriter(t *testing.T, server *localTapTestServer) *protocol.CaptureTapWriter {
	t.Helper()
	select {
	case writer := <-server.ready:
		return writer
	case <-time.After(2 * time.Second):
		t.Fatal("server did not accept tap connection")
	}
	return nil
}

func TestLocalTapPeerReceivesTailThenEOFAndSendsKeyframeControl(t *testing.T) {
	path, server := startLocalTapTestServer(t)
	peer, err := NewLocalTapPeer(LocalTapPeerConfig{SocketPath: path, TapID: 9, TenantID: "tenant", EpisodeID: "episode", Epoch: 3, QueuePackets: 16})
	if err != nil {
		t.Fatal(err)
	}
	pulled := localTapTestTrack()
	if err := peer.RegisterTracks([]captureplane.PulledCaptureTrack{pulled}); err != nil {
		t.Fatal(err)
	}
	control := waitLocalTapControl(t, server, protocol.CaptureTapFrameStart)
	if control.start.TapID != 9 || len(control.start.Tracks) != 1 || control.start.Tracks[0].Owner != "owner" || control.start.Tracks[0].Track != "camera" {
		t.Fatalf("start %+v", control.start)
	}
	writer := waitLocalTapWriter(t, server)
	begin, err := protocol.EncodeCaptureTapTrackBegin(protocol.CaptureTapTrackBegin{TapID: 9, StreamID: 21, Owner: "owner", Track: "camera", Codec: protocol.CaptureTapCodecVP8, Source: protocol.CaptureTapSourceCamera, Kind: protocol.CaptureTapKindVideo, Layer: protocol.CaptureTapLayerHigh, PayloadType: 96, ClockRate: 90000, SSRC: 1234})
	if err != nil {
		t.Fatal(err)
	}
	if !writer.EnqueueFrame(begin, true) {
		t.Fatal("track begin dropped")
	}
	track, err := peer.WaitForTrack(t.Context(), pulled.MID)
	if err != nil {
		t.Fatal(err)
	}
	if track.Codec() != "vp8" || track.RID() != "high" {
		t.Fatalf("codec %q rid %q", track.Codec(), track.RID())
	}

	const count = 12
	payloads := make([][]byte, count)
	for index := 0; index < count; index++ {
		payloads[index] = bytes.Repeat([]byte{byte(index + 1)}, 180)
		if !writer.EnqueueMedia(&protocol.CaptureTapMedia{TapID: 9, StreamID: 21, ExtendedSequence: uint64(5000 + index), Timestamp: uint32(index * 3000), SSRC: 1234, ArrivalUnixNano: time.Now().UnixNano(), Flags: protocol.CaptureTapMediaMarker, PayloadType: 96, Payload: payloads[index]}) {
			t.Fatalf("media %d dropped", index)
		}
	}
	// The close is the abrupt-SFU-exit shape at the receiver: no stop control, just EOF.
	// Every frame the writer accepted must still be readable before the EOF.
	if err := writer.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
		t.Fatal(err)
	}
	for index := 0; index < count; index++ {
		if err := track.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
			t.Fatal(err)
		}
		packet, _, err := track.ReadRTP()
		if err != nil {
			t.Fatalf("tail packet %d: %v", index, err)
		}
		if packet.SequenceNumber != uint16(5000+index) || packet.SSRC != 1234 || !bytes.Equal(packet.Payload, payloads[index]) {
			t.Fatalf("tail packet %d mismatch: %+v", index, packet)
		}
		releaseCaptureRTP(track, packet)
	}
	if err := track.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}
	_, _, err = track.ReadRTP()
	if !errors.Is(err, io.EOF) {
		t.Fatalf("after tail: %v", err)
	}

	if err := peer.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestLocalTapPeerSendsKeyframeAndStopControl(t *testing.T) {
	path, server := startLocalTapTestServer(t)
	peer, err := NewLocalTapPeer(LocalTapPeerConfig{SocketPath: path, TapID: 10, TenantID: "tenant", EpisodeID: "episode", Epoch: 4})
	if err != nil {
		t.Fatal(err)
	}
	pulled := localTapTestTrack()
	if err := peer.RegisterTracks([]captureplane.PulledCaptureTrack{pulled}); err != nil {
		t.Fatal(err)
	}
	waitLocalTapControl(t, server, protocol.CaptureTapFrameStart)
	writer := waitLocalTapWriter(t, server)
	begin, err := protocol.EncodeCaptureTapTrackBegin(protocol.CaptureTapTrackBegin{TapID: 10, StreamID: 33, Owner: "owner", Track: "camera", Codec: protocol.CaptureTapCodecVP8, Source: protocol.CaptureTapSourceCamera, Kind: protocol.CaptureTapKindVideo, Layer: protocol.CaptureTapLayerHigh, PayloadType: 96, ClockRate: 90000, SSRC: 1234})
	if err != nil {
		t.Fatal(err)
	}
	writer.EnqueueFrame(begin, true)
	if _, err := peer.WaitForTrack(t.Context(), pulled.MID); err != nil {
		t.Fatal(err)
	}
	if err := peer.RequestKeyFrame(pulled.MID); err != nil {
		t.Fatal(err)
	}
	control := waitLocalTapControl(t, server, protocol.CaptureTapFrameKeyframe)
	if control.keyframe.TapID != 10 || control.keyframe.StreamID != 33 {
		t.Fatalf("keyframe control %+v", control.keyframe)
	}
	if err := peer.Close(); err != nil {
		t.Fatal(err)
	}
	if stop := waitLocalTapControl(t, server, protocol.CaptureTapFrameStop); stop.stop.TapID != 10 {
		t.Fatalf("stop control %+v", stop.stop)
	}
}

func TestLocalTapEOFFlushesFinalBundleWithoutTailLoss(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows does not always wake a blocked AF_UNIX read when the peer closes, and the tap runs only on Linux SFU hosts")
	}
	path, server := startLocalTapTestServer(t)
	peer, err := NewLocalTapPeer(LocalTapPeerConfig{SocketPath: path, TapID: 11, TenantID: "tenant", EpisodeID: "episode", Epoch: 5, QueuePackets: 32})
	if err != nil {
		t.Fatal(err)
	}
	pulled := localTapTestTrack()
	if err := peer.RegisterTracks([]captureplane.PulledCaptureTrack{pulled}); err != nil {
		t.Fatal(err)
	}
	waitLocalTapControl(t, server, protocol.CaptureTapFrameStart)
	writer := waitLocalTapWriter(t, server)
	begin, err := protocol.EncodeCaptureTapTrackBegin(protocol.CaptureTapTrackBegin{TapID: 11, StreamID: 44, Owner: "owner", Track: "camera", Codec: protocol.CaptureTapCodecVP8, Source: protocol.CaptureTapSourceCamera, Kind: protocol.CaptureTapKindVideo, Layer: protocol.CaptureTapLayerHigh, PayloadType: 96, ClockRate: 90000, SSRC: 77})
	if err != nil {
		t.Fatal(err)
	}
	writer.EnqueueFrame(begin, true)
	track, err := peer.WaitForTrack(t.Context(), pulled.MID)
	if err != nil {
		t.Fatal(err)
	}
	const count = 24
	for index := 0; index < count; index++ {
		payload := bytes.Repeat([]byte{byte(index)}, 240)
		if !writer.EnqueueMedia(&protocol.CaptureTapMedia{TapID: 11, StreamID: 44, ExtendedSequence: uint64(1000 + index), Timestamp: uint32(index * 3000), SSRC: 77, ArrivalUnixNano: time.Now().UnixNano(), Flags: protocol.CaptureTapMediaMarker, PayloadType: 96, Payload: payload}) {
			t.Fatalf("media %d dropped", index)
		}
	}
	if err := writer.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
		t.Fatal(err)
	}

	encryption := recordingbundle.EncryptionContext{Environment: "test", TenantID: "tenant", EpisodeID: "episode", RecordingID: "recording", JobID: "job", BundleSchema: recordingbundle.Version, KeyHandle: "key"}
	assembler, err := recordingbundle.NewAssembler(recordingbundle.AssemblerConfig{RecordingID: "recording", CaptureEpoch: 5, Sequence: 1, RecorderEnvelopeDigest: strings.Repeat("a", 64), Encryption: encryption, AllocationVersion: 1, TargetDurationMilliseconds: 10_000})
	if err != nil {
		t.Fatal(err)
	}
	identity := recordingbundle.TrackIdentity{TrackID: "camera", Epoch: 1, MID: "0", Codec: "vp8", Layer: "high"}
	for index := 0; index < count; index++ {
		_ = track.SetReadDeadline(time.Now().Add(2 * time.Second))
		packet, _, err := track.ReadRTP()
		if err != nil {
			t.Fatalf("tail packet %d before bundle flush: %v", index, err)
		}
		mono := int64(index * 20)
		if err := assembler.AddPacket(recordingbundle.MediaPacket{Track: identity, Packet: recordingbundle.RTPPacket{SequenceNumber: packet.SequenceNumber, ExtendedSequenceNumber: uint64(packet.SequenceNumber), Timestamp: packet.Timestamp, SSRC: packet.SSRC, PayloadType: packet.PayloadType, Marker: packet.Marker, Payload: packet.Payload}, MonotonicMilliseconds: mono, MediaMilliseconds: mono}); err != nil {
			t.Fatalf("assemble tail packet %d: %v", index, err)
		}
		releaseCaptureRTP(track, packet)
	}
	_ = track.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := track.ReadRTP(); !errors.Is(err, io.EOF) {
		t.Fatalf("expected EOF after tail, got %v", err)
	}
	if err := assembler.Close(recordingbundle.CloseReasonFinalStop, count*20, count*20); err != nil {
		t.Fatal(err)
	}
	sealed, err := assembler.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	if sealed.PacketCount != count || len(sealed.Bundle.Fragments) != 1 || len(sealed.Bundle.Fragments[0].Packets) != count {
		t.Fatalf("sealed bundle packets %d fragments %+v", sealed.PacketCount, sealed.Bundle.Fragments)
	}
	key := bytes.Repeat([]byte{7}, 32)
	encrypted, err := recordingbundle.Encrypt(key, sealed.Bundle)
	if err != nil {
		t.Fatal(err)
	}
	decrypted, err := recordingbundle.Decrypt(key, encrypted)
	if err != nil {
		t.Fatal(err)
	}
	if len(decrypted.Fragments) != 1 || len(decrypted.Fragments[0].Packets) != count || decrypted.Manifest.CloseReason != recordingbundle.CloseReasonFinalStop {
		t.Fatalf("decrypted bundle lost tail: %+v", decrypted.Manifest)
	}
	_ = peer.Close()
}
