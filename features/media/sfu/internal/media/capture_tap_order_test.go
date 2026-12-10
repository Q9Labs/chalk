package media

import (
	"fmt"
	"math"
	"net"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
	"github.com/q9labs/chalk/features/media/sfu/protocol/taptest"
)

type captureTapOrderRig struct {
	registration *captureTapRegistration
	writer       *protocol.CaptureTapWriter
	client       *net.UnixConn
	publications []*publication
	frames       chan captureTapOrderFrame
	// reading is held to stall the recorder and force writer backpressure.
	reading sync.Mutex
	// ingested counts the packets ingest has offered each publication.
	ingested []atomic.Uint64
}
type captureTapOrderFrame struct {
	frameType byte
	payload   []byte
}

// newCaptureTapOrderRig wires a registration to a real tap writer on a Unix
// socket and reads every frame the recorder would see.
func newCaptureTapOrderRig(t *testing.T, publications int) *captureTapOrderRig {
	t.Helper()
	dir := taptest.SocketDir(t, "taporder")
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: filepath.Join(dir, "tap.sock"), Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	accepted := make(chan *net.UnixConn, 1)
	go func() {
		conn, _ := listener.AcceptUnix()
		accepted <- conn
	}()
	client, err := net.DialUnix("unix", nil, listener.Addr().(*net.UnixAddr))
	if err != nil {
		t.Fatal(err)
	}
	server := <-accepted
	writer, err := protocol.NewCaptureTapWriter(server, protocol.DefaultCaptureTapWriterConfig())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = writer.Close(); _ = client.Close() })
	conn := &captureTapConn{server: &captureTapServer{}, conn: server, writer: writer}
	rig := &captureTapOrderRig{
		registration: &captureTapRegistration{conn: conn, tapID: 5, tenant: "tenant", episode: "episode", streams: map[captureTapStreamKey]*captureTapStream{}},
		writer:       writer, client: client, frames: make(chan captureTapOrderFrame, 1<<16),
	}
	authority := &sourceAuthority{}
	authority.window.Store(&leaseWindow{since: 0, until: math.MaxInt64})
	selectors := make([]protocol.CaptureTapTrackSelector, 0, publications)
	for index := range publications {
		session := &Session{id: fmt.Sprintf("owner-%d", index/2)}
		pub := &publication{session: session, name: fmt.Sprintf("mic-%d", index), source: "microphone", kind: webrtc.RTPCodecTypeAudio, authority: authority}
		rig.publications = append(rig.publications, pub)
		selectors = append(selectors, protocol.CaptureTapTrackSelector{Owner: session.id, Track: pub.name, Source: protocol.CaptureTapSourceMicrophone, Kind: protocol.CaptureTapKindAudio})
	}
	rig.registration.addTracks(selectors)
	rig.ingested = make([]atomic.Uint64, publications)
	go func() {
		defer close(rig.frames)
		reader := protocol.NewCaptureTapFrameReader(client)
		for {
			rig.reading.Lock()
			rig.reading.Unlock()
			frameType, payload, err := reader.Read()
			if err != nil {
				return
			}
			rig.frames <- captureTapOrderFrame{frameType: frameType, payload: append([]byte(nil), payload...)}
		}
	}()
	return rig
}

// ingest forwards a contiguous packet stream on every publication, the way
// live ingress does, until stop is called.
func (r *captureTapOrderRig) ingest() (stop func()) {
	var done atomic.Bool
	var wg sync.WaitGroup
	for index, pub := range r.publications {
		layer := &ingressLayer{ssrc: uint32(1000 + index)}
		wg.Go(func() {
			for sequence := uint64(1); !done.Load(); sequence++ {
				packet := &rtpPacket{extSeq: sequence, timestamp: uint32(sequence * 960), payload: []byte{0xf8, byte(sequence)}, arrival: 1}
				pub.forwardTapStreams(layer, packet, &rtp.Header{PayloadType: 111})
				r.ingested[index].Add(1)
				time.Sleep(20 * time.Microsecond)
			}
		})
	}
	return func() { done.Store(true); wg.Wait() }
}

// waitIngested waits until ingest has offered each of the first publications
// packets more, so a loaded runner cannot end a stream before it carried media.
func (r *captureTapOrderRig) waitIngested(t *testing.T, publications int, packets uint64) {
	t.Helper()
	start := make([]uint64, publications)
	for index := range start {
		start[index] = r.ingested[index].Load()
	}
	deadline := time.Now().Add(10 * time.Second)
	for index := range start {
		for r.ingested[index].Load() < start[index]+packets {
			if time.Now().After(deadline) {
				t.Fatalf("publication %d ingested too slowly", index)
			}
			time.Sleep(time.Millisecond)
		}
	}
}

// check reads every frame after the writer closes and proves the stream
// contract: TrackBegin before the first media frame, every live gap reported
// in DroppedSinceLast (backpressure is explicit, never silent), and TrackEnd
// after the last media frame.
func (r *captureTapOrderRig) check(t *testing.T, streams int, wantEnds map[byte]int) {
	t.Helper()
	_ = r.writer.Close()
	// Windows does not always wake a blocked AF_UNIX read when the peer
	// closes, so the reader also stops at a deadline well past the drain.
	_ = r.client.SetReadDeadline(time.Now().Add(5 * time.Second))
	begun, ended := map[uint32]bool{}, map[uint32]bool{}
	last, media := map[uint32]uint64{}, map[uint32]int{}
	ends, drops := map[byte]int{}, 0
	for frame := range r.frames {
		switch frame.frameType {
		case protocol.CaptureTapFrameTrackBegin:
			begin, err := protocol.DecodeCaptureTapTrackBegin(frame.payload)
			if err != nil || begun[begin.StreamID] {
				t.Fatalf("track begin %+v err %v repeated %v", begin, err, begun[begin.StreamID])
			}
			begun[begin.StreamID] = true
		case protocol.CaptureTapFrameMedia:
			packet, err := protocol.DecodeCaptureTapMedia(frame.payload)
			if err != nil {
				t.Fatal(err)
			}
			switch {
			case !begun[packet.StreamID]:
				t.Fatalf("stream %d media sequence %d arrived before its TrackBegin", packet.StreamID, packet.ExtendedSequence)
			case ended[packet.StreamID]:
				t.Fatalf("stream %d media sequence %d arrived after its TrackEnd", packet.StreamID, packet.ExtendedSequence)
			case last[packet.StreamID] != 0 && packet.ExtendedSequence != last[packet.StreamID]+1+uint64(packet.DroppedSinceLast):
				t.Fatalf("stream %d lost media silently: sequence %d after %d, reported %d dropped", packet.StreamID, packet.ExtendedSequence, last[packet.StreamID], packet.DroppedSinceLast)
			}
			drops += int(packet.DroppedSinceLast)
			last[packet.StreamID] = packet.ExtendedSequence
			media[packet.StreamID]++
		case protocol.CaptureTapFrameTrackEnd:
			end, err := protocol.DecodeCaptureTapTrackEnd(frame.payload)
			if err != nil || !begun[end.StreamID] || ended[end.StreamID] {
				t.Fatalf("track end %+v err %v begun %v ended %v", end, err, begun[end.StreamID], ended[end.StreamID])
			}
			ended[end.StreamID] = true
			ends[end.Reason]++
		}
	}
	if len(begun) != streams || len(ended) != len(begun) {
		t.Fatalf("want %d streams, %d begun, %d ended", streams, len(begun), len(ended))
	}
	// A stream may lose every frame of its life only to explicit backpressure:
	// a loaded runner starves the recorder while ingest keeps the ring full.
	for stream := range begun {
		if media[stream] == 0 && r.writer.Stats().Dropped == 0 {
			t.Fatalf("stream %d carried no media between TrackBegin and TrackEnd, and the writer refused none", stream)
		}
	}
	for reason, want := range wantEnds {
		if ends[reason] != want {
			t.Fatalf("TrackEnd reasons %v, want %v", ends, wantEnds)
		}
	}
	if stats := r.writer.Stats(); drops > int(stats.Dropped) {
		t.Fatalf("streams reported %d drops, the writer refused only %d frames", drops, stats.Dropped)
	} else if stats.Dropped != 0 {
		t.Logf("writer backpressure refused %d frames; streams reported %d before their next frame", stats.Dropped, drops)
	}
}

// TestCaptureTapLiveAttachAnnouncesBeforeMediaAndEndsAfterIt attaches a tap
// to publications that are already forwarding, the case of a recording that
// starts mid-Episode, then stops the tap while ingress is still running.
func TestCaptureTapLiveAttachAnnouncesBeforeMediaAndEndsAfterIt(t *testing.T) {
	for range 20 {
		rig := newCaptureTapOrderRig(t, 8)
		stop := rig.ingest()
		time.Sleep(2 * time.Millisecond)
		var attach sync.WaitGroup
		for _, pub := range rig.publications {
			attach.Go(func() { rig.registration.attach(pub) })
		}
		attach.Wait()
		time.Sleep(10 * time.Millisecond)
		rig.registration.close(true)
		stop()
		rig.check(t, 8, map[byte]int{protocol.CaptureTapTrackEndTapStopped: 8})
	}
}

// TestCaptureTapReleaseEndsLiveStreamsAndRestartAnnouncesAgain removes tracks
// from a live tap and starts them again, as a plan that drops and restores a
// track does. Each round trip is a new stream with its own TrackBegin.
func TestCaptureTapReleaseEndsLiveStreamsAndRestartAnnouncesAgain(t *testing.T) {
	for range 10 {
		rig := newCaptureTapOrderRig(t, 8)
		stop := rig.ingest()
		for _, pub := range rig.publications {
			rig.registration.attach(pub)
		}
		time.Sleep(5 * time.Millisecond)
		released := make([]protocol.CaptureTapTrackSelector, 0, 4)
		for _, pub := range rig.publications[:4] {
			released = append(released, protocol.CaptureTapTrackSelector{Owner: pub.session.id, Track: pub.name, Source: protocol.CaptureTapSourceMicrophone, Kind: protocol.CaptureTapKindAudio})
		}
		rig.registration.release(released)
		time.Sleep(5 * time.Millisecond)
		rig.registration.addTracks(released)
		for _, pub := range rig.publications[:4] {
			rig.registration.attach(pub)
		}
		rig.waitIngested(t, 4, 50)
		rig.registration.close(true)
		stop()
		rig.check(t, 12, map[byte]int{protocol.CaptureTapTrackEndReleased: 4, protocol.CaptureTapTrackEndTapStopped: 8})
	}
}

// TestCaptureTapBackpressureReportsEveryDroppedFrame stalls the recorder until
// the socket and the writer ring are full, so consecutive media frames are
// refused. The next delivered frame must report all of them.
func TestCaptureTapBackpressureReportsEveryDroppedFrame(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the Windows tap writer blocks instead of refusing frames, so it has no backpressure to test")
	}
	rig := newCaptureTapOrderRig(t, 1)
	pub := rig.publications[0]
	rig.registration.attach(pub)
	layer := &ingressLayer{ssrc: 7}
	payload := make([]byte, 1000)
	rig.reading.Lock()
	sequence := uint64(0)
	for rig.writer.Stats().Dropped < 50 {
		sequence++
		pub.forwardTapStreams(layer, &rtpPacket{extSeq: sequence, payload: payload, arrival: 1}, &rtp.Header{PayloadType: 111})
		if sequence > 1_000_000 {
			t.Fatal("tap writer never refused a frame")
		}
	}
	rig.reading.Unlock()
	time.Sleep(50 * time.Millisecond)
	for range 3 {
		sequence++
		pub.forwardTapStreams(layer, &rtpPacket{extSeq: sequence, payload: payload, arrival: 1}, &rtp.Header{PayloadType: 111})
		time.Sleep(5 * time.Millisecond)
	}
	rig.registration.close(true)
	rig.check(t, 1, map[byte]int{protocol.CaptureTapTrackEndTapStopped: 1})
}
