package protocol

// captureTapWriteOutcome tells admission whether a frame reached the kernel
// synchronously, could not be written without violating order, or failed the tap.
type captureTapWriteOutcome byte

const (
	captureTapWriteWritten captureTapWriteOutcome = iota
	captureTapWriteBackpressured
	captureTapWriteFailed
)

// writeThrough serializes and writes one frame while holding writeMu. A frame
// is acknowledged only after the complete frame is in the kernel. If a backlog
// exists, a newer frame may not overtake it; the caller must drop media or queue
// important control instead. A partial write is fatal because the byte stream
// can no longer be reframed safely.
func (w *CaptureTapWriter) writeThrough(size int, encode func([]byte)) captureTapWriteOutcome {
	if size <= 0 || size > w.cfg.SlotBytes || size > int(^uint16(0)) {
		return captureTapWriteFailed
	}
	w.writeMu.Lock()
	defer w.writeMu.Unlock()
	w.mu.Lock()
	closed, failed, pending := w.closing, w.failed, w.ring.count
	w.mu.Unlock()
	if failed || closed {
		return captureTapWriteFailed
	}
	if pending != 0 {
		return captureTapWriteBackpressured
	}
	encode(w.direct[:size])
	n, err := writeCaptureTapv(w.fd, w.conn, [][]byte{w.direct[:size]})
	if err == nil && n == size {
		w.enqueued.Add(1)
		w.framesWritten.Add(1)
		w.bytesWritten.Add(uint64(n))
		return captureTapWriteWritten
	}
	if captureTapWouldBlock(err) {
		w.wouldBlock.Add(1)
		return captureTapWriteBackpressured
	}
	if err != nil || n != 0 {
		w.writeErrors.Add(1)
		w.fail()
		return captureTapWriteFailed
	}
	w.wouldBlock.Add(1)
	return captureTapWriteBackpressured
}

// flushLocked writes one batch and serializes it with synchronous producer
// writes. The caller must not hold writeMu.
func (w *CaptureTapWriter) flushLocked(iovs [][]byte) (int, error) {
	w.writeMu.Lock()
	defer w.writeMu.Unlock()
	return writeCaptureTapv(w.fd, w.conn, iovs)
}
