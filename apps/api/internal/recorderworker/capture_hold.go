package recorderworker

import (
	"context"
	"math"
	"runtime/debug"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// captureEventOverhead is what a held packet costs beside its payload: its header, event and bookkeeping.
	captureEventOverhead = 256
	holdFullRetry        = 50 * time.Millisecond
)

// captureRoom bounds the media that all captures of one worker keep in memory while the API does not answer. It belongs
// to the worker and not to a capture, because the captures share its container whatever the slot count.
type captureRoom struct {
	bytes atomic.Int64
	limit int64
}

// captureRoomPercent is the part of the worker's memory limit (GOMEMLIMIT) that held media may take.
// Measured with the API away for 60 seconds, twelve captures of ten microphones and four cameras each, in the container
// of the usual node (384 MB, GOMEMLIMIT 320 MiB, half a CPU): at 30 the container peaks at 305 MB, and at 40 at 352 MB,
// past the 345 MB from which the kernel slows it down. At 30 that load is held whole for 17 seconds.
const captureRoomPercent = 30

func newCaptureRoom() *captureRoom {
	limit := debug.SetMemoryLimit(-1)
	if limit == math.MaxInt64 {
		limit = 320 << 20 // none is set, as in a test: that of the usual node
	}
	return &captureRoom{limit: limit / 100 * captureRoomPercent}
}

// captureHold counts the media a capture has received and not yet written into a bundle. Such media waits in two places:
// here until the API confirms that it was allowed, then in the captureWriteQueue until the pieces before it are saved.
type captureHold struct {
	worker *captureRoom
	bytes  atomic.Int64
	failed chan captureRuntimeEvent // readers' failures, which wait for no confirmation

	mu      sync.Mutex
	waiting []captureRuntimeEvent
}

func newCaptureHold(worker *captureRoom) *captureHold {
	if worker == nil {
		worker = newCaptureRoom()
	}
	return &captureHold{worker: worker, failed: make(chan captureRuntimeEvent, 256)}
}

func (h *captureHold) add(bytes int64) {
	h.bytes.Add(bytes)
	h.worker.bytes.Add(bytes)
}

// full is the same for every capture of the worker. Each fills the shared room as fast as its media arrives, so they all
// ride out the same time.
func (h *captureHold) full() bool { return h.worker.bytes.Load() >= h.worker.limit }

// close drops the media that nothing confirmed and gives the worker its room back.
func (h *captureHold) close() {
	h.take(func(captureRuntimeEvent) captureRuling { return captureDrop })
	h.worker.bytes.Add(-h.bytes.Swap(0))
}

// receive keeps the readers' media in the order it came. When the hold is full it stops receiving: the readers block,
// the transport drops what arrives, and the recording carries on with a gap.
func (h *captureHold) receive(ctx context.Context, readers <-chan captureRuntimeEvent) {
	for {
		from := readers
		var room <-chan time.Time
		if h.full() {
			from, room = nil, time.After(holdFullRetry)
		}
		select {
		case event := <-from:
			if event.err != nil {
				_ = sendCaptureRuntimeEvent(ctx, h.failed, event)
				continue
			}
			h.add(event.heldBytes())
			h.mu.Lock()
			h.waiting = append(h.waiting, event)
			h.mu.Unlock()
		case <-room:
		case <-ctx.Done():
			return
		}
	}
}

type captureRuling int

const (
	captureWait captureRuling = iota
	captureKeep
	captureDrop
)

// take removes the waiting media that rule keeps or drops, and returns what it keeps in the order it came.
func (h *captureHold) take(rule func(captureRuntimeEvent) captureRuling) []captureRuntimeEvent {
	h.mu.Lock()
	defer h.mu.Unlock()
	var kept, waiting []captureRuntimeEvent
	for _, event := range h.waiting {
		bytes := event.heldBytes() // before the packet goes back to its transport
		switch rule(event) {
		case captureWait:
			waiting = append(waiting, event)
			continue
		case captureKeep:
			kept = append(kept, event)
		case captureDrop:
			releaseCaptureRTP(event.track, event.packet)
		}
		h.add(-bytes)
	}
	h.waiting = waiting
	return kept
}

func (h *captureHold) empty() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.waiting) == 0
}

// heldBytes is the memory an event keeps: the whole buffer behind the payload, because the transports reuse theirs.
func (e captureRuntimeEvent) heldBytes() int64 {
	if e.packet == nil {
		return captureEventOverhead
	}
	return int64(cap(e.packet.Payload)) + captureEventOverhead
}
