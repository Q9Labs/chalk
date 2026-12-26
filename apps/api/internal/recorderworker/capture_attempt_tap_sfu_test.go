package recorderworker

import (
	"net"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
	"github.com/q9labs/chalk/features/media/sfu/protocol/taptest"
)

// tapTestSFU is the SFU end of the local capture tap: the shared protocol
// writer and frame codec, the start-upsert, release and stop rules, and a
// levelled Opus or VP8 publisher per selected track. A stream's generator stops
// before its TrackEnd is written, as the SFU's stream lock guarantees.
type tapTestSFU struct {
	path string
	// realTime paces each stream at one 20 ms Opus frame per 20 ms, so media time is wall time; otherwise a test
	// second carries four seconds of speech.
	realTime bool

	mu       sync.Mutex
	writer   *protocol.CaptureTapWriter
	next     uint32
	streams  map[localTapStreamKey]*tapTestStream
	started  []string
	released []string
	stops    int
	done     chan struct{}
}
type tapTestStream struct {
	id   uint32
	key  atomic.Bool   // the next picture is a keyframe
	keys atomic.Int64  // how often one was asked for
	sent atomic.Uint64 // the last packet's sequence number
	stop chan struct{}
	done chan struct{}
}

const tapTestPacketInterval = 5 * time.Millisecond

// sent returns the sequence number of the last packet of track.
func (s *tapTestSFU) sent(track captureplane.PulledCaptureTrack) uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.streams[localTapStreamKey{owner: track.OwnerReference.String(), track: track.TrackReference.String()}].sent.Load()
}

func startTapTestSFU(t *testing.T) *tapTestSFU {
	return startPacedTapTestSFU(t, false)
}
func startPacedTapTestSFU(t *testing.T, realTime bool) *tapTestSFU {
	t.Helper()
	dir := taptest.SocketDir(t, "taprun")
	sfu := &tapTestSFU{path: filepath.Join(dir, "capture.sock"), realTime: realTime, streams: map[localTapStreamKey]*tapTestStream{}, done: make(chan struct{})}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: sfu.path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close(); <-sfu.done })
	go sfu.serve(listener)
	return sfu
}
func (s *tapTestSFU) serve(listener *net.UnixListener) {
	defer close(s.done)
	conn, err := listener.AcceptUnix()
	if err != nil {
		return
	}
	writer, err := protocol.NewCaptureTapWriter(conn, protocol.DefaultCaptureTapWriterConfig())
	if err != nil {
		_ = conn.Close()
		return
	}
	s.mu.Lock()
	s.writer = writer
	s.mu.Unlock()
	reader := protocol.NewCaptureTapFrameReader(conn)
	for {
		frameType, payload, err := reader.Read()
		if err != nil {
			break
		}
		s.control(frameType, payload)
	}
	s.endAll(0)
	_ = writer.Close()
}
func (s *tapTestSFU) control(frameType byte, payload []byte) {
	switch frameType {
	case protocol.CaptureTapFrameStart:
		start, err := protocol.DecodeCaptureTapStart(payload)
		if err != nil {
			return
		}
		for _, selector := range start.Tracks {
			s.begin(start.TapID, selector)
		}
	case protocol.CaptureTapFrameRelease:
		release, err := protocol.DecodeCaptureTapRelease(payload)
		if err != nil {
			return
		}
		for _, selector := range release.Tracks {
			s.mu.Lock()
			s.released = append(s.released, selector.Track)
			s.mu.Unlock()
			s.end(release.TapID, localTapStreamKey{owner: selector.Owner, track: selector.Track}, protocol.CaptureTapTrackEndReleased)
		}
	case protocol.CaptureTapFrameKeyframe:
		request, err := protocol.DecodeCaptureTapKeyframeRequest(payload)
		if err != nil {
			return
		}
		s.mu.Lock()
		for _, stream := range s.streams {
			if stream.id == request.StreamID {
				stream.key.Store(true)
				stream.keys.Add(1)
			}
		}
		s.mu.Unlock()
	case protocol.CaptureTapFrameStop:
		s.mu.Lock()
		s.stops++
		s.mu.Unlock()
		s.endAll(protocol.CaptureTapTrackEndTapStopped)
	}
}
func (s *tapTestSFU) begin(tapID uint32, selector protocol.CaptureTapTrackSelector) {
	key := localTapStreamKey{owner: selector.Owner, track: selector.Track}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.streams[key] != nil {
		return
	}
	s.next++
	stream := &tapTestStream{id: s.next, stop: make(chan struct{}), done: make(chan struct{})}
	s.streams[key] = stream
	s.started = append(s.started, selector.Track)
	begin := protocol.CaptureTapTrackBegin{
		TapID: tapID, StreamID: stream.id, Owner: selector.Owner, Track: selector.Track, Codec: protocol.CaptureTapCodecOpus,
		Source: selector.Source, Kind: selector.Kind, Layer: selector.Layer, PayloadType: 111, ClockRate: 48000, SSRC: 4000 + stream.id,
	}
	publish := s.publish
	if selector.Kind == protocol.CaptureTapKindVideo {
		begin.Codec, begin.PayloadType, begin.ClockRate = protocol.CaptureTapCodecVP8, 96, 90000
		publish = s.publishVideo
	}
	frame, err := protocol.EncodeCaptureTapTrackBegin(begin)
	if err != nil || !s.writer.EnqueueFrame(frame, true) {
		panic("tap test SFU could not announce a track")
	}
	go publish(tapID, stream)
}

// publish sends levelled speech every 5 ms, so a test second carries 200 packets.
func (s *tapTestSFU) publish(tapID uint32, stream *tapTestStream) {
	defer close(stream.done)
	speech := opusTranscriptTestPackets(opusTranscriptSpeechSection(0, 2_000))
	interval := tapTestPacketInterval
	if s.realTime {
		interval = 20 * time.Millisecond
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	dropped := uint32(0)
	for index := 0; ; index++ {
		select {
		case <-stream.stop:
			return
		case <-ticker.C:
		}
		packet := speech[index%len(speech)]
		media := &protocol.CaptureTapMedia{
			TapID: tapID, StreamID: stream.id, ExtendedSequence: uint64(index + 1), Timestamp: uint32(index * 960), SSRC: 4000 + stream.id,
			ArrivalUnixNano: time.Now().UnixNano(), AudioLevel: packet.AudioLevel, Flags: protocol.CaptureTapMediaHasAudioLevel | protocol.CaptureTapMediaMarker,
			DroppedSinceLast: dropped, PayloadType: 111, Payload: packet.RTP.Payload,
		}
		stream.sent.Store(media.ExtendedSequence)
		if s.writer.EnqueueMedia(media) {
			dropped = 0
		} else {
			dropped += 1 + media.DroppedSinceLast
		}
	}
}

// publishVideo sends a picture of one 1,000-byte packet every 5 ms. Only the first is a keyframe, and those asked for.
// A busy machine sends some late and none slower: a ticker would skip them, and the recorder rightly moves a camera
// whose own clock falls behind.
func (s *tapTestSFU) publishVideo(tapID uint32, stream *tapTestStream) {
	defer close(stream.done)
	stream.key.Store(true)
	var start time.Time
	for index := 0; ; index++ {
		select {
		case <-stream.stop:
			return
		case <-time.After(time.Until(start.Add(time.Duration(index) * tapTestPacketInterval))):
		}
		at := time.Now()
		if index == 0 {
			start = at
		}
		payload := make([]byte, 1_000)
		if stream.key.Swap(false) {
			copy(payload, vp8Key)
		} else {
			copy(payload, vp8Delta)
		}
		stream.sent.Store(uint64(index + 1))
		s.writer.EnqueueMedia(&protocol.CaptureTapMedia{
			TapID: tapID, StreamID: stream.id, ExtendedSequence: uint64(index + 1), Timestamp: uint32(index * 450), SSRC: 4000 + stream.id,
			ArrivalUnixNano: at.UnixNano(), Flags: protocol.CaptureTapMediaMarker, PayloadType: 96, Payload: payload,
		})
	}
}

// leave is a publisher leaving: its stream ends while the tap lives on.
func (s *tapTestSFU) leave(tapID uint32, owner, track string) {
	s.end(tapID, localTapStreamKey{owner: owner, track: track}, protocol.CaptureTapTrackEndPublicationClosed)
}
func (s *tapTestSFU) end(tapID uint32, key localTapStreamKey, reason byte) {
	s.mu.Lock()
	stream := s.streams[key]
	delete(s.streams, key)
	s.mu.Unlock()
	if stream == nil {
		return
	}
	close(stream.stop)
	<-stream.done
	if reason == 0 {
		return
	}
	frame, err := protocol.EncodeCaptureTapTrackEnd(protocol.CaptureTapTrackEnd{TapID: tapID, StreamID: stream.id, Reason: reason})
	if err == nil {
		s.writer.EnqueueFrame(frame, true)
	}
}
func (s *tapTestSFU) endAll(reason byte) {
	s.mu.Lock()
	keys := make([]localTapStreamKey, 0, len(s.streams))
	for key := range s.streams {
		keys = append(keys, key)
	}
	s.mu.Unlock()
	for _, key := range keys {
		s.end(captureTapID, key, reason)
	}
}
func (s *tapTestSFU) record() (started, released []string, stops int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.started...), append([]string(nil), s.released...), s.stops
}
