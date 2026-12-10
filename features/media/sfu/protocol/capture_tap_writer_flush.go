package protocol

import (
	"time"
)

func (w *CaptureTapWriter) waitForBatch() {
	timer := time.NewTimer(w.cfg.FlushInterval)
	defer timer.Stop()
	for {
		w.mu.Lock()
		frames, bytes, closing := w.ring.count, w.ring.pendingBytes, w.closing
		w.mu.Unlock()
		if frames == 0 || closing || frames >= w.cfg.FlushFrames || bytes >= w.cfg.FlushBytes {
			return
		}
		select {
		case <-w.wake:
			// A batched producer burst arrived; re-check the byte and frame thresholds.
		case <-timer.C:
			return
		}
	}
}
func (w *CaptureTapWriter) flush() {
	for {
		_, frames := w.snapshot()
		if frames == 0 {
			return
		}
		n, err := w.flushLocked(w.iovs[:frames])
		if err == nil && n > 0 {
			w.consume(n)
			w.bytesWritten.Add(uint64(n))
			continue
		}
		if captureTapWouldBlock(err) {
			w.wouldBlock.Add(1)
			w.mu.Lock()
			expired := w.closing && !w.closeDeadline.IsZero() && !time.Now().Before(w.closeDeadline)
			w.mu.Unlock()
			if expired {
				w.dropPending()
				return
			}
			captureTapWaitWritable(w.fd, time.Millisecond)
			continue
		}
		if err != nil {
			w.writeErrors.Add(1)
		}
		w.fail()
		return
	}
}

// snapshot builds the next writev batch. The iovecs point into ring slots. A
// producer cannot overwrite those slots while they are counted as pending.
func (w *CaptureTapWriter) snapshot() (total, frames int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.iovs = w.iovs[:0]
	if w.ring.count == 0 {
		return 0, 0
	}
	tail := w.ring.tail
	offset := w.ring.tailOffset
	for frames < w.ring.count && frames < w.cfg.FlushFrames {
		slot := w.ring.slot(w.cfg.SlotBytes, tail)
		length := int(w.ring.lens[tail])
		if length <= offset {
			break
		}
		part := slot[offset:length]
		w.iovs = append(w.iovs, part)
		total += len(part)
		frames++
		tail++
		if tail == w.cfg.RingSlots {
			tail = 0
		}
		offset = 0
	}
	return total, frames
}
func (w *CaptureTapWriter) consume(n int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	remaining := n
	for remaining > 0 && w.ring.count > 0 {
		frameRemaining := int(w.ring.lens[w.ring.tail]) - w.ring.tailOffset
		if remaining < frameRemaining {
			w.ring.tailOffset += remaining
			w.ring.pendingBytes -= remaining
			remaining = 0
			continue
		}
		remaining -= frameRemaining
		w.ring.pendingBytes -= frameRemaining
		w.ring.tailOffset = 0
		w.ring.tail++
		if w.ring.tail == w.cfg.RingSlots {
			w.ring.tail = 0
		}
		w.ring.count--
		w.framesWritten.Add(1)
	}
	w.flushes.Add(1)
}
func (w *CaptureTapWriter) dropPending() {
	w.mu.Lock()
	dropped := uint64(w.ring.count)
	w.ring.head, w.ring.tail, w.ring.count, w.ring.pendingBytes, w.ring.tailOffset = 0, 0, 0, 0, 0
	w.mu.Unlock()
	if dropped > 0 {
		w.dropped.Add(dropped)
	}
}
func (w *CaptureTapWriter) fail() {
	w.dropPending()
	w.mu.Lock()
	w.failed = true
	w.mu.Unlock()
	_ = w.conn.Close()
}

// Close stops admission, flushes what the non-blocking socket accepts within
// CloseFlushTimeout, and then closes the connection. It never waits for a
// stalled peer beyond that small bound.
func (w *CaptureTapWriter) Close() error {
	w.closeOnce.Do(func() {
		w.mu.Lock()
		w.closing = true
		w.closeDeadline = time.Now().Add(w.cfg.CloseFlushTimeout)
		w.mu.Unlock()
		w.notify()
		<-w.done
		w.closeErr = w.conn.Close()
	})
	return w.closeErr
}
