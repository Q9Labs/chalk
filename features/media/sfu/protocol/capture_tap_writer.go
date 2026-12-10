package protocol

import (
	"errors"
	"net"
	"sync"
	"sync/atomic"
	"time"
)

type CaptureTapWriterConfig struct {
	RingSlots         int
	SlotBytes         int
	FlushInterval     time.Duration
	FlushFrames       int
	FlushBytes        int
	CloseFlushTimeout time.Duration
}

func DefaultCaptureTapWriterConfig() CaptureTapWriterConfig {
	return CaptureTapWriterConfig{
		RingSlots:         1024,
		SlotBytes:         CaptureTapMaxFrameBytes,
		FlushInterval:     20 * time.Millisecond,
		FlushFrames:       128,
		FlushBytes:        128 << 10,
		CloseFlushTimeout: 100 * time.Millisecond,
	}
}
func (c CaptureTapWriterConfig) normalized() CaptureTapWriterConfig {
	defaults := DefaultCaptureTapWriterConfig()
	if c.RingSlots <= 0 {
		c.RingSlots = defaults.RingSlots
	}
	if c.SlotBytes <= 0 {
		c.SlotBytes = defaults.SlotBytes
	}
	if c.FlushInterval <= 0 {
		c.FlushInterval = defaults.FlushInterval
	}
	if c.FlushFrames <= 0 {
		c.FlushFrames = defaults.FlushFrames
	}
	if c.FlushBytes <= 0 {
		c.FlushBytes = defaults.FlushBytes
	}
	if c.CloseFlushTimeout <= 0 {
		c.CloseFlushTimeout = defaults.CloseFlushTimeout
	}
	if c.SlotBytes > CaptureTapMaxFrameBytes {
		c.SlotBytes = CaptureTapMaxFrameBytes
	}
	if c.FlushFrames > c.RingSlots {
		c.FlushFrames = c.RingSlots
	}
	return c
}

type CaptureTapWriterStats struct {
	Enqueued      uint64
	Dropped       uint64
	FramesWritten uint64
	BytesWritten  uint64
	Flushes       uint64
	WriteErrors   uint64
	WouldBlock    uint64
}
type captureTapRing struct {
	buf          []byte
	lens         []uint16
	head         int
	tail         int
	count        int
	pendingBytes int
	tailOffset   int
}

func newCaptureTapRing(slots, slotBytes int) *captureTapRing {
	return &captureTapRing{buf: make([]byte, slots*slotBytes), lens: make([]uint16, slots)}
}
func (r *captureTapRing) slot(slotBytes, index int) []byte {
	start := index * slotBytes
	return r.buf[start : start+slotBytes]
}

// CaptureTapWriter is the single-consumer micro-batching Unix socket writer
// shared by the SFU and the benchmark harness. Media producers are many
// goroutines; the socket writer is one. A slow peer never blocks a producer:
// a full bounded ring refuses the frame and counts the drop.
type CaptureTapWriter struct {
	conn     *net.UnixConn
	fd       int
	cfg      CaptureTapWriterConfig
	ring     *captureTapRing
	reserved int

	mu            sync.Mutex
	closing       bool
	failed        bool
	closeDeadline time.Time

	wake      chan struct{}
	done      chan struct{}
	closeOnce sync.Once
	closeErr  error

	enqueued      atomic.Uint64
	dropped       atomic.Uint64
	framesWritten atomic.Uint64
	bytesWritten  atomic.Uint64
	flushes       atomic.Uint64
	writeErrors   atomic.Uint64
	wouldBlock    atomic.Uint64

	// writeMu serializes synchronous producer writes with backlog flushes.
	// direct is owned by whoever holds writeMu.
	writeMu sync.Mutex
	direct  []byte

	// Owned by the writer goroutine.
	iovs [][]byte
}

func NewCaptureTapWriter(conn *net.UnixConn, cfg CaptureTapWriterConfig) (*CaptureTapWriter, error) {
	if conn == nil {
		return nil, errors.New("capture tap writer needs a Unix connection")
	}
	cfg = cfg.normalized()
	if cfg.SlotBytes < CaptureTapMaxFrameBytes {
		return nil, errors.New("capture tap slot is smaller than the largest frame")
	}
	fd, err := captureTapSocketFD(conn)
	if err != nil {
		return nil, err
	}
	reserved := cfg.RingSlots / 8
	if reserved < 1 {
		reserved = 1
	}
	if reserved > 32 {
		reserved = 32
	}
	writer := &CaptureTapWriter{
		conn: conn, fd: fd, cfg: cfg, ring: newCaptureTapRing(cfg.RingSlots, cfg.SlotBytes), reserved: reserved,
		direct: make([]byte, cfg.SlotBytes),
		wake:   make(chan struct{}, 1), done: make(chan struct{}), iovs: make([][]byte, 0, cfg.FlushFrames),
	}
	go writer.run()
	return writer, nil
}

// EnqueueFrame copies one control or metadata frame. Important frames may use
// the ring reserve that media cannot consume, so track metadata is not crowded
// out by a media burst.
func (w *CaptureTapWriter) EnqueueFrame(frame []byte, important bool) bool {
	outcome := w.writeThrough(len(frame), func(dst []byte) { copy(dst, frame) })
	if outcome == captureTapWriteWritten {
		return true
	}
	if outcome == captureTapWriteBackpressured && important {
		return w.enqueue(len(frame), true, func(dst []byte) { copy(dst, frame) })
	}
	w.dropped.Add(1)
	return false
}

// EnqueueMedia serializes one media frame directly into the ring. It performs
// one payload copy and no allocation.
func (w *CaptureTapWriter) EnqueueMedia(media *CaptureTapMedia) bool {
	if media == nil || len(media.Payload) > CaptureTapMaxRTPPayload {
		w.dropped.Add(1)
		return false
	}
	size := captureTapFrameHeader + CaptureTapMediaPayloadSize(len(media.Payload))
	if w.writeThrough(size, func(dst []byte) {
		fixed := EncodeCaptureTapMediaHeader(dst, media)
		copy(dst[fixed:], media.Payload)
	}) == captureTapWriteWritten {
		return true
	}
	w.dropped.Add(1)
	return false
}
func (w *CaptureTapWriter) enqueue(size int, important bool, encode func([]byte)) bool {
	if size <= 0 || size > w.cfg.SlotBytes || size > int(^uint16(0)) {
		w.dropped.Add(1)
		return false
	}
	w.mu.Lock()
	if w.closing || w.failed {
		w.mu.Unlock()
		w.dropped.Add(1)
		return false
	}
	free := w.cfg.RingSlots - w.ring.count
	if free == 0 || (!important && free <= w.reserved) {
		w.mu.Unlock()
		w.dropped.Add(1)
		return false
	}
	index := w.ring.head
	slot := w.ring.slot(w.cfg.SlotBytes, index)
	encode(slot)
	w.ring.lens[index] = uint16(size)
	w.ring.head++
	if w.ring.head == w.cfg.RingSlots {
		w.ring.head = 0
	}
	w.ring.count++
	w.ring.pendingBytes += size
	w.mu.Unlock()
	w.enqueued.Add(1)
	w.notify()
	return true
}
func (w *CaptureTapWriter) notify() {
	select {
	case w.wake <- struct{}{}:
	default:
	}
}
func (w *CaptureTapWriter) Stats() CaptureTapWriterStats {
	return CaptureTapWriterStats{
		Enqueued: w.enqueued.Load(), Dropped: w.dropped.Load(), FramesWritten: w.framesWritten.Load(), BytesWritten: w.bytesWritten.Load(),
		Flushes: w.flushes.Load(), WriteErrors: w.writeErrors.Load(), WouldBlock: w.wouldBlock.Load(),
	}
}
func (w *CaptureTapWriter) run() {
	defer close(w.done)
	for {
		if !w.waitForPending() {
			return
		}
		w.waitForBatch()
		w.flush()
		w.mu.Lock()
		closingDone := w.closing && w.ring.count == 0
		expired := w.closing && !w.closeDeadline.IsZero() && !time.Now().Before(w.closeDeadline)
		w.mu.Unlock()
		if closingDone {
			return
		}
		if expired {
			w.dropPending()
			return
		}
	}
}
func (w *CaptureTapWriter) waitForPending() bool {
	for {
		w.mu.Lock()
		pending, closing := w.ring.count, w.closing
		w.mu.Unlock()
		if pending > 0 {
			return true
		}
		if closing {
			return false
		}
		select {
		case <-w.wake:
		}
	}
}
