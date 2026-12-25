package tests

// The forwarding bench's load: classes of Participants, their receivers, the send time each
// packet carries, and the latency histograms.

import (
	"context"
	"encoding/binary"
	"fmt"
	"math"
	"net"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"

	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// benchClass is one Episode of the bench: Participants that publish and receive each other.
type benchClass struct {
	people    []*participant
	receivers []*benchReceiver
}

func joinBenchClass(t *testing.T, svc *service, grants *benchGrants, load benchLoad, index int, latency *benchLatency) *benchClass {
	t.Helper()
	class := &benchClass{}
	episode := fmt.Sprintf("bench-%d", index)
	t.Cleanup(func() {
		_, _ = svc.call(t, "/v1/episodes/end", protocol.EndEpisodeRequest{TenantID: liveTenant, EpisodeID: episode}, nil)
	})
	what := publishing{cameras: 1, chunks: [2]int{liveChunk, liveChunk},
		frameBytes: [3]int{frameBytes(load.cameraKbps[0]), frameBytes(load.cameraKbps[1])}, stamp: true}
	for person := range load.people {
		p := &participant{name: fmt.Sprintf("c%dp%d", index, person),
			scope: protocol.Scope{TenantID: liveTenant, EpisodeID: episode, ParticipantID: fmt.Sprintf("p%d", person), Generation: 1}}
		p.peer = newBenchPeer(t)
		class.receivers = append(class.receivers, receiveBench(p.peer, latency))
		var created protocol.CreateSessionResponse
		svc.mustCall(t, "/v1/sessions", protocol.CreateSessionRequest{OperationID: op(), Scope: p.scope}, &created)
		p.conn = created.ConnectionID
		svc.grantSources(t, p.scope)
		grants.add(p.scope)
		p.publish(t, svc, what)
		class.people = append(class.people, p)
	}
	for _, person := range class.people {
		var tracks []protocol.Track
		for _, other := range class.people {
			if other != person {
				tracks = append(tracks, remote(other, micName), remote(other, cameraTrack(0)))
			}
		}
		for batch := range slices.Chunk(tracks, protocol.MaxTracksPerRequest) {
			person.pull(t, svc, batch)
		}
	}
	return class
}

// newBenchPeer is a browser-like Pion peer on its own UDP socket, without the netem link.
func newBenchPeer(t *testing.T) *peer {
	t.Helper()
	conn, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return newPeerThrough(t, conn, true, true)
}

// benchReceiver counts what one Participant receives and records each packet's latency.
type benchReceiver struct {
	packets atomic.Uint64
}

func receiveBench(p *peer, latency *benchLatency) *benchReceiver {
	r := &benchReceiver{}
	p.pc.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		histogram := &latency.video
		if track.Kind() == webrtc.RTPCodecTypeAudio {
			histogram = &latency.audio
		}
		go func() {
			buffer := make([]byte, 1500)
			var packet rtp.Packet
			for {
				n, _, err := track.Read(buffer)
				if err != nil {
					return
				}
				at := benchClock()
				r.packets.Add(1)
				if packet.Unmarshal(buffer[:n]) != nil {
					continue
				}
				if sent, ok := readStamp(packet.Payload); ok {
					histogram.record(time.Duration(at - sent))
				}
			}
		}()
	})
	return r
}

// The bench stamps each packet's send time into the last bytes of its payload, after a marker,
// so a receiver in the same process measures latency on one clock.
var (
	benchEpoch  = time.Now()
	stampMarker = [4]byte{'s', 't', 'm', 'p'}
)

const stampSize = len(stampMarker) + 8

func benchClock() int64 { return int64(time.Since(benchEpoch)) }

// writeStamp writes the send time into the end of payload when it has room past the VP8 descriptor and header.
func writeStamp(payload []byte) {
	if len(payload) < 16+stampSize {
		return
	}
	tail := payload[len(payload)-stampSize:]
	copy(tail, stampMarker[:])
	binary.BigEndian.PutUint64(tail[len(stampMarker):], uint64(benchClock()))
}

func readStamp(payload []byte) (int64, bool) {
	if len(payload) < stampSize {
		return 0, false
	}
	tail := payload[len(payload)-stampSize:]
	if [4]byte(tail[:4]) != stampMarker {
		return 0, false
	}
	return int64(binary.BigEndian.Uint64(tail[4:])), true
}

// benchLatency is the latency of every packet the receivers got, by kind.
type benchLatency struct{ audio, video latencyHistogram }

func (l *benchLatency) reset() {
	l.audio.reset()
	l.video.reset()
}

// latencyHistogram counts latencies in 10 µs buckets up to 100 ms.
type latencyHistogram struct {
	mu      sync.Mutex
	buckets [10000]uint64
	over    uint64
	max     time.Duration
	count   uint64
}

const latencyBucket = 10 * time.Microsecond

func (h *latencyHistogram) record(d time.Duration) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.count++
	h.max = max(h.max, d)
	if index := int(d / latencyBucket); index >= 0 && index < len(h.buckets) {
		h.buckets[index]++
	} else {
		h.over++
	}
}

func (h *latencyHistogram) reset() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.buckets, h.over, h.max, h.count = [len(h.buckets)]uint64{}, 0, 0, 0
}

// summary reports the quantiles in microseconds, each the top of its bucket, or the maximum
// for one past the buckets.
func (h *latencyHistogram) summary() map[string]float64 {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := map[string]float64{"count": float64(h.count), "max": float64(h.max.Microseconds())}
	if h.count == 0 {
		return out
	}
	for _, q := range []struct {
		name  string
		share float64
	}{{"p50", 0.5}, {"p90", 0.9}, {"p99", 0.99}, {"p999", 0.999}} {
		want := uint64(math.Ceil(q.share * float64(h.count)))
		var seen uint64
		out[q.name] = float64(h.max.Microseconds())
		for index, count := range h.buckets {
			if seen += count; seen >= want {
				out[q.name] = float64((time.Duration(index+1) * latencyBucket).Microseconds())
				break
			}
		}
	}
	return out
}

func sendMic(ctx context.Context, track *webrtc.TrackLocalStaticRTP, sent *atomic.Int64, what publishing, levelID uint8) {
	ticker := time.NewTicker(time.Second / micRate)
	defer ticker.Stop()
	for index := 0; ; index++ {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		packet := &rtp.Packet{
			Header:  rtp.Header{Version: 2, PayloadType: 111, SequenceNumber: uint16(index), Timestamp: uint32(index * 960), Marker: true},
			Payload: make([]byte, 80),
		}
		if what.stamp {
			writeStamp(packet.Payload)
		}
		if levelID != 0 {
			if err := packet.Header.SetExtensionWithProfile(levelID, []byte{what.level(index)}, rtp.ExtensionProfileOneByte); err != nil {
				return
			}
		}
		if err := track.WriteRTP(packet); err != nil {
			return
		}
		sent.Add(1)
	}
}
