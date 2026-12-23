package recorderworker

import (
	"context"
	"sync/atomic"
	"time"
)

const (
	// captureHoldBytes bounds the media one capture keeps in memory while the API does not answer. Two cameras and two
	// microphones fill it in about a minute; an API restart takes under ten seconds. Two captures share a call server's
	// worker, which stops growing at 320 MiB, so both can fill theirs.
	captureHoldBytes = 48 << 20
	// captureEventOverhead is what a held packet costs beside its payload: its header, event and bookkeeping.
	captureEventOverhead = 256
	holdFullRetry        = 50 * time.Millisecond
)

// captureHold counts the media a capture has received and not yet written into a bundle. Such media waits in two places:
// in pass until the API confirms its plan, then in the captureWriteQueue until the pieces before it are saved.
type captureHold struct {
	bytes  atomic.Int64
	oldest atomic.Int64 // when the first event waiting in pass arrived, in Unix nanoseconds; zero while none waits
}

func (h *captureHold) add(bytes int64) { h.bytes.Add(bytes) }

func (h *captureHold) full() bool { return h.bytes.Load() >= captureHoldBytes }

// writtenUpTo returns at, or when the oldest media still waiting arrived if that is earlier: a checkpoint that says no
// media came must not reach past media that is only waiting for the API.
func (h *captureHold) writtenUpTo(at time.Time) time.Time {
	if oldest := h.oldest.Load(); oldest != 0 && oldest < at.UnixNano() {
		return time.Unix(0, oldest).UTC()
	}
	return at
}

func (h *captureHold) note(waiting []captureRuntimeEvent) {
	if len(waiting) == 0 || waiting[0].at.IsZero() {
		h.oldest.Store(0)
		return
	}
	h.oldest.Store(waiting[0].at.UnixNano())
}

// pass moves the readers' events to the capture loop in order and keeps those the loop has not taken, so media is still
// received while the loop waits for the API. When the hold is full it stops receiving: the readers block, the transport
// drops what arrives, and the recording carries on with a gap.
func (h *captureHold) pass(ctx context.Context, readers <-chan captureRuntimeEvent, loop chan<- captureRuntimeEvent) {
	var waiting []captureRuntimeEvent
	for {
		receive := readers
		var send chan<- captureRuntimeEvent
		var next captureRuntimeEvent
		var bytes int64 // measured before the send, because the loop may give the packet back right after it
		var room <-chan time.Time
		if len(waiting) > 0 {
			send, next, bytes = loop, waiting[0], waiting[0].heldBytes()
		}
		if h.full() {
			receive, room = nil, time.After(holdFullRetry)
		}
		select {
		case event := <-receive:
			waiting = append(waiting, event)
			h.add(event.heldBytes())
			h.note(waiting)
		case send <- next:
			waiting[0] = captureRuntimeEvent{}
			waiting = waiting[1:]
			h.add(-bytes)
			h.note(waiting)
		case <-room:
		case <-ctx.Done():
			return
		}
	}
}

// heldBytes is the memory an event keeps: the whole buffer behind the payload, because the transports reuse theirs.
func (e captureRuntimeEvent) heldBytes() int64 {
	if e.packet == nil {
		return captureEventOverhead
	}
	return int64(cap(e.packet.Payload)) + captureEventOverhead
}
