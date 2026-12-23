package recorderworker

import (
	"context"
	"sync"
)

// captureWriteQueue runs the bundle writer's work in order and away from the capture loop. Saving a piece needs the API,
// so a piece that cannot be saved yet waits here with everything recorded after it, while the loop goes on receiving
// media, checking plans and noticing a stop. The first piece of work that fails ends the queue; the rest is dropped.
type captureWriteQueue struct {
	hold   *captureHold
	cancel context.CancelFunc
	failed chan error // the first failure, for the capture loop
	done   chan struct{}

	mu     sync.Mutex
	work   []captureWrite
	closed bool
	wake   chan struct{}
	err    error // set before done closes
}

type captureWrite struct {
	bytes   int64
	run     func(context.Context) error
	release func() // returns the media, whether or not run was reached
}

func startCaptureWriteQueue(hold *captureHold) *captureWriteQueue {
	ctx, cancel := context.WithCancel(context.Background())
	q := &captureWriteQueue{hold: hold, cancel: cancel, failed: make(chan error, 1), done: make(chan struct{}), wake: make(chan struct{}, 1)}
	go q.loop(ctx)
	return q
}

func (q *captureWriteQueue) loop(ctx context.Context) {
	defer close(q.done)
	for {
		write, ok := q.next()
		if !ok {
			return
		}
		if q.err == nil {
			if q.err = captureOperation(func() error { return write.run(ctx) }); q.err != nil {
				q.failed <- q.err
			}
		}
		if write.release != nil {
			write.release()
		}
		q.hold.add(-write.bytes)
	}
}

// next returns the oldest work, waiting for some; false means the queue is closed and empty.
func (q *captureWriteQueue) next() (captureWrite, bool) {
	for {
		q.mu.Lock()
		if len(q.work) > 0 {
			write := q.work[0]
			q.work[0] = captureWrite{}
			q.work = q.work[1:]
			q.mu.Unlock()
			return write, true
		}
		closed := q.closed
		q.mu.Unlock()
		if closed {
			return captureWrite{}, false
		}
		<-q.wake
	}
}

// put adds work. It never waits, because the capture loop must not.
func (q *captureWriteQueue) put(write captureWrite) {
	q.hold.add(write.bytes)
	q.mu.Lock()
	q.work = append(q.work, write)
	q.mu.Unlock()
	q.signal()
}

func (q *captureWriteQueue) signal() {
	select {
	case q.wake <- struct{}{}:
	default:
	}
}

// drain finishes the work in the queue and ends it. When ctx ends first, the work in progress is cancelled and the rest
// is dropped with ctx's error.
func (q *captureWriteQueue) drain(ctx context.Context) error {
	q.mu.Lock()
	q.closed = true
	q.mu.Unlock()
	q.signal()
	select {
	case <-q.done:
	case <-ctx.Done():
		q.cancel()
		<-q.done
		return ctx.Err()
	}
	q.cancel()
	return q.err
}
