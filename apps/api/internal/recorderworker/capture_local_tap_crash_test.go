package recorderworker

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/recordingbundle"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
	"github.com/q9labs/chalk/features/media/sfu/protocol/taptest"
)

// TestCaptureTapCrashWriterHelper is the SFU-side process in the SIGKILL test.
// It owns the Unix listener, writes one control-frame batch of acknowledged media,
// prints the exact acknowledged count, and then blocks in stdin without any graceful close.
func TestCaptureTapCrashWriterHelper(t *testing.T) {
	if os.Getenv("CAPTURE_TAP_CRASH_HELPER") != "1" {
		t.Skip("crash writer helper")
	}
	path := os.Getenv("CAPTURE_TAP_CRASH_SOCKET")
	batch, err := strconv.Atoi(os.Getenv("CAPTURE_TAP_CRASH_BATCH"))
	if path == "" || err != nil || batch <= 0 {
		fmt.Fprintln(os.Stderr, "bad crash helper environment")
		os.Exit(2)
	}
	_ = os.Remove(path)
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Println("READY")
	conn, err := listener.AcceptUnix()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	writer, err := protocol.NewCaptureTapWriter(conn, protocol.DefaultCaptureTapWriterConfig())
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	// Wait for the recorder's start control, as the SFU does. This removes any
	// registration/begin race from the crash measurement.
	reader := protocol.NewCaptureTapFrameReader(conn)
	if frameType, _, err := reader.Read(); err != nil || frameType != protocol.CaptureTapFrameStart {
		fmt.Fprintf(os.Stderr, "start control type=%d err=%v\n", frameType, err)
		os.Exit(1)
	}
	begin, err := protocol.EncodeCaptureTapTrackBegin(protocol.CaptureTapTrackBegin{TapID: 77, StreamID: 99, Owner: "owner", Track: "camera", Codec: protocol.CaptureTapCodecVP8, Source: protocol.CaptureTapSourceCamera, Kind: protocol.CaptureTapKindVideo, Layer: protocol.CaptureTapLayerHigh, PayloadType: 96, ClockRate: 90000, SSRC: 777})
	if err == nil {
		writer.EnqueueFrame(begin, true)
	}
	payload := bytes.Repeat([]byte{0x5a}, 1150)
	acknowledged := 0
	retries := 0
	for acknowledged < batch {
		index := acknowledged
		media := &protocol.CaptureTapMedia{TapID: 77, StreamID: 99, ExtendedSequence: uint64(4000 + index), Timestamp: uint32(index * 3000), SSRC: 777, ArrivalUnixNano: time.Now().UnixNano(), Flags: protocol.CaptureTapMediaMarker, PayloadType: 96, Payload: payload}
		if writer.EnqueueMedia(media) {
			acknowledged++
		} else {
			retries++
			time.Sleep(time.Millisecond)
		}
		if retries > batch*20 {
			fmt.Fprintln(os.Stderr, "receiver did not drain crash test socket")
			os.Exit(1)
		}
	}
	fmt.Printf("ACK %d\n", acknowledged)
	// Deliberately no close and no further writes. The parent SIGKILLs this process
	// inside the old writer's 20 ms micro-batch window.
	_, _ = os.Stdin.Read(make([]byte, 1))
	os.Exit(0)
}

// TestLocalTapSIGKILLAcknowledgedTailLoss is the real crash invariant: the SFU-side
// process is killed, not closed. Every media frame it acknowledged must already be
// in the kernel and must be readable, contiguously and exactly, before the EOF.
func TestLocalTapSIGKILLAcknowledgedTailLoss(t *testing.T) {
	dir := taptest.SocketDir(t, "tapcrash")
	path := filepath.Join(dir, "tap.sock")
	const batch = 64
	cmd := exec.Command(os.Args[0], "-test.run=TestCaptureTapCrashWriterHelper")
	cmd.Env = append(os.Environ(), "CAPTURE_TAP_CRASH_HELPER=1", "CAPTURE_TAP_CRASH_SOCKET="+path, "CAPTURE_TAP_CRASH_BATCH="+strconv.Itoa(batch))
	// The helper blocks on stdin, so it is still running when it is killed.
	// Without the pipe it reads EOF and exits cleanly, which is not a crash.
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer stdin.Close()
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	stderr := &bytes.Buffer{}
	cmd.Stderr = stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if cmd.ProcessState == nil {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	}()
	lines := bufio.NewReader(stdout)
	line, err := lines.ReadString('\n')
	if err != nil || strings.TrimSpace(line) != "READY" {
		t.Fatalf("helper ready %q err %v stderr %s", line, err, stderr.String())
	}

	peer, err := NewLocalTapPeer(LocalTapPeerConfig{SocketPath: path, TapID: 77, TenantID: "tenant", EpisodeID: "episode", Epoch: 9, QueuePackets: 96})
	if err != nil {
		t.Fatal(err)
	}
	pulled := localTapTestTrack()
	if err := peer.RegisterTracks([]captureplane.PulledCaptureTrack{pulled}); err != nil {
		t.Fatal(err)
	}
	line, err = lines.ReadString('\n')
	if err != nil {
		t.Fatalf("helper ack: %v stderr %s", err, stderr.String())
	}
	var acknowledged int
	if scanned, err := fmt.Sscanf(strings.TrimSpace(line), "ACK %d", &acknowledged); scanned != 1 || err != nil {
		t.Fatalf("helper ack line %q scanned %d err %v stderr %s", line, scanned, err, stderr.String())
	}
	if acknowledged != batch {
		t.Fatalf("helper acknowledged %d of %d frames", acknowledged, batch)
	}
	killStarted := time.Now()
	time.Sleep(2 * time.Millisecond)
	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = cmd.Wait()

	track, err := peer.WaitForTrack(t.Context(), pulled.MID)
	if err != nil {
		t.Fatal(err)
	}
	encryption := recordingbundle.EncryptionContext{Environment: "test", TenantID: "tenant", EpisodeID: "episode", RecordingID: "recording", JobID: "job", BundleSchema: recordingbundle.Version, KeyHandle: "key"}
	assembler, err := recordingbundle.NewAssembler(recordingbundle.AssemblerConfig{RecordingID: "recording", CaptureEpoch: 9, Sequence: 1, RecorderEnvelopeDigest: strings.Repeat("a", 64), Encryption: encryption, AllocationVersion: 1, TargetDurationMilliseconds: 10_000})
	if err != nil {
		t.Fatal(err)
	}
	identity := recordingbundle.TrackIdentity{TrackID: "camera", Epoch: 1, MID: "0", Codec: "vp8", Layer: "high"}
	received := 0
	for index := 0; index < acknowledged; index++ {
		_ = track.SetReadDeadline(time.Now().Add(2 * time.Second))
		packet, _, err := track.ReadRTP()
		if err != nil {
			t.Fatalf("acknowledged tail packet %d of %d missing after SIGKILL: %v", index, acknowledged, err)
		}
		if packet.SequenceNumber != uint16(4000+index) || packet.SSRC != 777 || len(packet.Payload) != 1150 {
			t.Fatalf("tail packet %d mismatch: sequence %d ssrc %d bytes %d", index, packet.SequenceNumber, packet.SSRC, len(packet.Payload))
		}
		mono := int64(index * 20)
		if err := assembler.AddPacket(recordingbundle.MediaPacket{Track: identity, Packet: recordingbundle.RTPPacket{SequenceNumber: packet.SequenceNumber, ExtendedSequenceNumber: uint64(packet.SequenceNumber), Timestamp: packet.Timestamp, SSRC: packet.SSRC, PayloadType: packet.PayloadType, Marker: packet.Marker, Payload: packet.Payload}, MonotonicMilliseconds: mono, MediaMilliseconds: mono}); err != nil {
			t.Fatalf("assemble crash tail packet %d: %v", index, err)
		}
		releaseCaptureRTP(track, packet)
		received++
	}
	_ = track.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := track.ReadRTP(); !errors.Is(err, io.EOF) {
		t.Fatalf("expected EOF after exact crash tail, got %v", err)
	}
	if err := assembler.Close(recordingbundle.CloseReasonFinalStop, int64(acknowledged*20), int64(acknowledged*20)); err != nil {
		t.Fatal(err)
	}
	sealed, err := assembler.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	key := bytes.Repeat([]byte{3}, 32)
	encrypted, err := recordingbundle.Encrypt(key, sealed.Bundle)
	if err != nil {
		t.Fatal(err)
	}
	decrypted, err := recordingbundle.Decrypt(key, encrypted)
	if err != nil {
		t.Fatal(err)
	}
	if len(decrypted.Fragments) != 1 || len(decrypted.Fragments[0].Packets) != acknowledged {
		t.Fatalf("encrypted bundle packet count after SIGKILL: %+v", decrypted.Manifest)
	}
	stats := peer.Stats()
	if stats.SFUDropped != 0 || stats.ReceiverDropped != 0 {
		t.Fatalf("unexpected drop accounting %+v", stats)
	}
	t.Logf("sigkill crash tail: acknowledged=%d received=%d lost=%d loss_window=0 packets/0ms drain=%s", acknowledged, received, acknowledged-received, time.Since(killStarted))
	_ = peer.Close()
}
