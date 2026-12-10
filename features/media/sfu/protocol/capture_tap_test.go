package protocol

import (
	"bytes"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func captureTapTestPair(t *testing.T) (server, client *net.UnixConn) {
	t.Helper()
	// macOS sockaddr_un paths are short, so t.TempDir()'s long test path cannot bind.
	dir, err := os.MkdirTemp("/tmp", "captap")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	path := filepath.Join(dir, "tap.sock")
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	accepted := make(chan *net.UnixConn, 1)
	go func() {
		conn, err := listener.AcceptUnix()
		if err == nil {
			accepted <- conn
		}
	}()
	client, err = net.DialUnix("unix", nil, &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	server = <-accepted
	t.Cleanup(func() { _ = server.Close(); _ = client.Close() })
	return server, client
}

func TestCaptureTapControlRoundTrip(t *testing.T) {
	start := CaptureTapStart{TapID: 7, TenantID: "tenant", EpisodeID: "episode", Tracks: []CaptureTapTrackSelector{{Owner: "owner", Track: "camera", Source: CaptureTapSourceCamera, Kind: CaptureTapKindVideo, Layer: CaptureTapLayerHigh}}}
	frames, err := EncodeCaptureTapStart(start)
	if err != nil || len(frames) != 1 {
		t.Fatalf("frames %d err %v", len(frames), err)
	}
	frameType, payload, err := readOneCaptureTapFrame(frames[0])
	if err != nil {
		t.Fatal(err)
	}
	if frameType != CaptureTapFrameStart {
		t.Fatalf("frame type %d", frameType)
	}
	decoded, err := DecodeCaptureTapStart(payload)
	if err != nil {
		t.Fatal(err)
	}
	if decoded.TapID != start.TapID || decoded.TenantID != start.TenantID || decoded.EpisodeID != start.EpisodeID || len(decoded.Tracks) != 1 || decoded.Tracks[0] != start.Tracks[0] {
		t.Fatalf("decoded %+v, want %+v", decoded, start)
	}

	begin := CaptureTapTrackBegin{TapID: 7, StreamID: 9, Owner: "owner", Track: "camera", Codec: CaptureTapCodecVP8, Source: CaptureTapSourceCamera, Kind: CaptureTapKindVideo, Layer: CaptureTapLayerHigh, PayloadType: 96, ClockRate: 90000, SSRC: 44}
	frame, err := EncodeCaptureTapTrackBegin(begin)
	if err != nil {
		t.Fatal(err)
	}
	frameType, payload, err = readOneCaptureTapFrame(frame)
	if err != nil {
		t.Fatal(err)
	}
	decodedBegin, err := DecodeCaptureTapTrackBegin(payload)
	if err != nil || frameType != CaptureTapFrameTrackBegin {
		t.Fatalf("type %d err %v", frameType, err)
	}
	if decodedBegin != begin {
		t.Fatalf("decoded begin %+v, want %+v", decodedBegin, begin)
	}
}

func readOneCaptureTapFrame(frame []byte) (byte, []byte, error) {
	reader := NewCaptureTapFrameReader(bytes.NewReader(frame))
	return reader.Read()
}

func TestCaptureTapWriterWriteThroughMedia(t *testing.T) {
	server, client := captureTapTestPair(t)
	writer, err := NewCaptureTapWriter(server, CaptureTapWriterConfig{RingSlots: 64, SlotBytes: CaptureTapMaxFrameBytes, FlushInterval: 2 * time.Millisecond, FlushFrames: 16, FlushBytes: 64 << 10, CloseFlushTimeout: 100 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	payload := bytes.Repeat([]byte{0x42}, 300)
	for sequence := uint64(1); sequence <= 20; sequence++ {
		media := &CaptureTapMedia{TapID: 3, StreamID: 5, ExtendedSequence: sequence, Timestamp: uint32(sequence * 3000), SSRC: 77, ArrivalUnixNano: int64(sequence) * int64(time.Millisecond), PayloadType: 96, Payload: payload}
		if !writer.EnqueueMedia(media) {
			t.Fatalf("media %d was not admitted", sequence)
		}
	}
	reader := NewCaptureTapFrameReader(client)
	for sequence := uint64(1); sequence <= 20; sequence++ {
		frameType, encoded, err := reader.Read()
		if err != nil {
			t.Fatalf("read %d: %v", sequence, err)
		}
		if frameType != CaptureTapFrameMedia {
			t.Fatalf("frame %d type %d", sequence, frameType)
		}
		media, err := DecodeCaptureTapMedia(encoded)
		if err != nil {
			t.Fatal(err)
		}
		if media.ExtendedSequence != sequence || media.SSRC != 77 || !bytes.Equal(media.Payload, payload) {
			t.Fatalf("media %+v", media)
		}
	}
	if err := writer.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
		t.Fatal(err)
	}
	stats := writer.Stats()
	if stats.FramesWritten != 20 || stats.Flushes != 0 {
		t.Fatalf("write-through stats %+v", stats)
	}
}

func TestCaptureTapWriterStallDropsWithoutBlockingProducer(t *testing.T) {
	server, client := captureTapTestPair(t)
	_ = client // deliberately unread: its receive buffer fills and the writer must drop
	writer, err := NewCaptureTapWriter(server, CaptureTapWriterConfig{RingSlots: 16, SlotBytes: CaptureTapMaxFrameBytes, FlushInterval: time.Millisecond, FlushFrames: 16, FlushBytes: 64 << 10, CloseFlushTimeout: 20 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	payload := bytes.Repeat([]byte{0x7f}, CaptureTapMaxRTPPayload)
	started := time.Now()
	dropped := false
	for index := 0; index < 128 && time.Since(started) < 300*time.Millisecond; index++ {
		media := &CaptureTapMedia{TapID: 1, StreamID: 1, ExtendedSequence: uint64(index), PayloadType: 96, Payload: payload}
		if !writer.EnqueueMedia(media) {
			dropped = true
			break
		}
		time.Sleep(time.Millisecond)
	}
	if !dropped {
		t.Fatalf("stalled writer admitted every frame; stats %+v", writer.Stats())
	}
	if elapsed := time.Since(started); elapsed > 300*time.Millisecond {
		t.Fatalf("producer loop stalled for %s", elapsed)
	}
	_ = writer.Close()
	stats := writer.Stats()
	if stats.Dropped == 0 || stats.WouldBlock == 0 {
		t.Fatalf("stats %+v", stats)
	}
}

func TestCaptureTapWriterCloseFlushesThenEOF(t *testing.T) {
	server, client := captureTapTestPair(t)
	writer, err := NewCaptureTapWriter(server, CaptureTapWriterConfig{RingSlots: 16, SlotBytes: CaptureTapMaxFrameBytes, FlushInterval: time.Millisecond, FlushFrames: 16, FlushBytes: 64 << 10, CloseFlushTimeout: 100 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	read := make(chan error, 1)
	go func() {
		reader := NewCaptureTapFrameReader(client)
		count := 0
		for {
			_, _, err := reader.Read()
			if errors.Is(err, io.EOF) {
				read <- nil
				return
			}
			if err != nil {
				read <- err
				return
			}
			count++
		}
	}()
	for sequence := uint64(1); sequence <= 5; sequence++ {
		if !writer.EnqueueMedia(&CaptureTapMedia{TapID: 1, StreamID: 1, ExtendedSequence: sequence, PayloadType: 96, Payload: []byte{byte(sequence)}}) {
			t.Fatal("admission failed")
		}
	}
	if err := writer.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
		t.Fatal(err)
	}
	if err := <-read; err != nil {
		t.Fatal(err)
	}
	if stats := writer.Stats(); stats.FramesWritten != 5 {
		t.Fatalf("stats %+v", stats)
	}
}
