package recorderworker

import (
	"fmt"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/rtp"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

type LocalTapPeerConfig struct {
	SocketPath   string
	TapID        uint32
	TenantID     string
	EpisodeID    string
	Epoch        captureplane.CaptureEpoch
	QueuePackets int
}
type localTapStreamKey struct {
	owner string
	track string
}

// releaseCaptureRTP returns reusable storage for capture transports that own
// their packet memory. Pion tracks do not implement the optional interface.
func releaseCaptureRTP(track CaptureMediaTrack, packet *rtp.Packet) {
	if track == nil || packet == nil {
		return
	}
	if reusable, ok := track.(interface{ ReleaseRTP(*rtp.Packet) }); ok {
		reusable.ReleaseRTP(packet)
	}
}

type localTapPacket struct {
	packet *rtp.Packet
}
type localTapTrack struct {
	peer    *LocalTapPeer
	capture captureplane.PulledCaptureTrack

	mu    sync.Mutex
	codec string
	rid   string
	bound bool
	ended bool

	boundCh   chan struct{}
	done      chan struct{}
	closeOnce sync.Once
	queue     chan localTapPacket
	deadline  atomic.Int64
	releaseMu sync.Mutex
	releases  map[*rtp.Packet]*localTapBuffer

	// Owned by the peer read goroutine.
	sequenceInit bool
	lastSequence uint64

	// Owned by the single ReadRTP goroutine.
	timer *time.Timer
}

func (t *localTapTrack) CaptureTrack() captureplane.PulledCaptureTrack { return t.capture }
func (t *localTapTrack) MID() captureplane.ProviderReference           { return t.capture.MID }
func (t *localTapTrack) Codec() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.codec
}
func (t *localTapTrack) RID() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.rid
}

// AudioLevelExtensionID names the extension ID the receiver uses when it
// rebuilds the SFU's RFC 6464 byte, so bundle assembly reads it exactly as it
// does from a Pion track.
func (t *localTapTrack) AudioLevelExtensionID() uint8 { return localTapAudioLevelExtensionID }
func (t *localTapTrack) SetReadDeadline(at time.Time) error {
	t.deadline.Store(at.UnixNano())
	return nil
}

type localTapTimeoutError struct{}

func (localTapTimeoutError) Error() string   { return "local capture tap read timeout" }
func (localTapTimeoutError) Timeout() bool   { return true }
func (localTapTimeoutError) Temporary() bool { return true }
func (t *localTapTrack) ReadRTP() (*rtp.Packet, interceptor.Attributes, error) {
	for {
		// Queued tail media wins over a close, which is the zero-tail-loss rule on EOF.
		select {
		case item := <-t.queue:
			return item.packet, nil, nil
		default:
		}
		deadline := t.deadline.Load()
		var timeout <-chan time.Time
		if deadline != 0 {
			delay := time.Until(time.Unix(0, deadline))
			if delay <= 0 {
				return nil, nil, localTapTimeoutError{}
			}
			if t.timer == nil {
				t.timer = time.NewTimer(delay)
			} else {
				t.timer.Reset(delay)
			}
			timeout = t.timer.C
		}
		select {
		case item := <-t.queue:
			return item.packet, nil, nil
		case <-t.done:
			if len(t.queue) == 0 && t.peer.drainedForEOF() {
				return nil, nil, io.EOF
			}
			if err := t.waitDrain(timeout); err != nil {
				return nil, nil, err
			}
		case <-timeout:
			return nil, nil, localTapTimeoutError{}
		}
	}
}

// waitDrain holds this track's EOF while the dead socket's tail is still in
// flight on other tracks. The capture attempt stops at the first EOF it sees,
// so reporting it early would drop acknowledged frames another reader had not
// yet handed to the bundle writer. The read deadline still bounds the wait.
func (t *localTapTrack) waitDrain(timeout <-chan time.Time) error {
	select {
	case <-timeout:
		return localTapTimeoutError{}
	case <-time.After(time.Millisecond):
		return nil
	}
}
func (t *localTapTrack) bind(begin protocol.CaptureTapTrackBegin) {
	t.mu.Lock()
	t.codec = localTapCodecName(begin.Codec)
	t.rid = localTapLayerName(begin.Layer)
	already := t.bound
	t.bound = true
	t.mu.Unlock()
	if !already {
		close(t.boundCh)
	}
}

// ReleaseRTP returns the packet and its payload buffer to the receiver pools.
func (t *localTapTrack) ReleaseRTP(packet *rtp.Packet) {
	if packet == nil {
		return
	}
	t.releaseMu.Lock()
	buffer := t.releases[packet]
	delete(t.releases, packet)
	t.releaseMu.Unlock()
	t.peer.pool.release(packet, buffer)
}
func (t *localTapTrack) enqueue(media protocol.CaptureTapMedia, pool *localTapPacketPool) bool {
	if len(media.Payload) > localTapMaxPayload {
		return false
	}
	packet, buffer := pool.packet(media)
	item := localTapPacket{packet: packet}
	t.releaseMu.Lock()
	t.releases[packet] = buffer
	t.releaseMu.Unlock()
	select {
	case t.queue <- item:
		return true
	default:
		t.releaseMu.Lock()
		delete(t.releases, packet)
		t.releaseMu.Unlock()
		pool.release(packet, buffer)
		return false
	}
}
func (t *localTapTrack) close() {
	t.closeOnce.Do(func() {
		t.mu.Lock()
		t.ended = true
		t.mu.Unlock()
		close(t.done)
	})
}

// LocalTapPeer is the recorder side of the Unix-socket tap. It implements the
// same CapturePeer surface as the Pion capture peer so the bundle writer,
// loss feedback, keyframe pacing, encryption and upload pipeline are unchanged.
type LocalTapPeerStats struct {
	SFUDropped               uint64
	ReceiverDropped          uint64
	SequenceGapPackets       uint64
	SequenceAccountingErrors uint64
}
type LocalTapPeer struct {
	conn      *net.UnixConn
	cfg       LocalTapPeerConfig
	pool      *localTapPacketPool
	done      chan struct{}
	closeOnce sync.Once

	writeMu sync.Mutex

	mu                 sync.Mutex
	tracks             map[localTapStreamKey]*localTapTrack
	byMID              map[string]*localTapTrack
	byStream           map[uint32]*localTapTrack
	closed             bool
	connClosed         bool
	readErr            error
	sfuDropped         atomic.Uint64
	receiverDropped    atomic.Uint64
	sequenceGapPackets atomic.Uint64
	sequenceErrors     atomic.Uint64
}

func NewLocalTapPeer(cfg LocalTapPeerConfig) (*LocalTapPeer, error) {
	if cfg.SocketPath == "" || cfg.TapID == 0 || cfg.TenantID == "" || cfg.EpisodeID == "" || cfg.Epoch == 0 {
		return nil, fmt.Errorf("%w: local capture tap config is incomplete", ErrInvalidCaptureAttempt)
	}
	conn, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: cfg.SocketPath, Net: "unix"})
	if err != nil {
		return nil, fmt.Errorf("connect local capture tap %q: %w", cfg.SocketPath, err)
	}
	peer := &LocalTapPeer{conn: conn, cfg: cfg, pool: newLocalTapPacketPool(), done: make(chan struct{}), tracks: map[localTapStreamKey]*localTapTrack{}, byMID: map[string]*localTapTrack{}, byStream: map[uint32]*localTapTrack{}}
	go peer.read()
	return peer, nil
}
func (p *LocalTapPeer) Epoch() captureplane.CaptureEpoch { return p.cfg.Epoch }
func (p *LocalTapPeer) RegisterTracks(tracks []captureplane.PulledCaptureTrack) error {
	if len(tracks) == 0 {
		return nil
	}
	selectors := make([]protocol.CaptureTapTrackSelector, 0, len(tracks))
	pending := make([]*localTapTrack, 0, len(tracks))
	for _, pulled := range tracks {
		selector, err := localTapSelector(pulled)
		if err != nil {
			return err
		}
		selectors = append(selectors, selector)
		key := localTapStreamKey{owner: selector.Owner, track: selector.Track}
		queueSize := p.cfg.QueuePackets
		if queueSize <= 0 {
			queueSize = 256
		}
		track := &localTapTrack{peer: p, capture: pulled, boundCh: make(chan struct{}), done: make(chan struct{}), queue: make(chan localTapPacket, queueSize), releases: map[*rtp.Packet]*localTapBuffer{}}
		p.mu.Lock()
		if p.closed {
			p.mu.Unlock()
			return io.EOF
		}
		if existing := p.tracks[key]; existing != nil {
			p.mu.Unlock()
			continue
		}
		p.tracks[key] = track
		p.byMID[pulled.MID.String()] = track
		p.mu.Unlock()
		pending = append(pending, track)
	}
	if len(pending) == 0 {
		return nil
	}
	frame, err := protocol.EncodeCaptureTapStart(protocol.CaptureTapStart{TapID: p.cfg.TapID, TenantID: p.cfg.TenantID, EpisodeID: p.cfg.EpisodeID, Tracks: selectors})
	if err != nil {
		return err
	}
	return p.writeControl(frame)
}
