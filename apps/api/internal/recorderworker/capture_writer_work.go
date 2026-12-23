package recorderworker

import (
	"context"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
)

// The capture loop hands the writer its work through these methods. With a queue they return at once and a failure
// reaches the loop through queue.failed; without one the work runs in place.

func (w *captureBundleWriter) do(run func(context.Context) error) error {
	return w.doHolding(0, run, nil)
}

func (w *captureBundleWriter) doHolding(bytes int64, run func(context.Context) error, release func()) error {
	if w.queue != nil {
		w.queue.put(captureWrite{bytes: bytes, run: run, release: release})
		return nil
	}
	if release != nil {
		defer release()
	}
	return run(context.Background())
}

// startWithoutMedia reports the recording ready and starts its clock when nobody publishes yet.
func (w *captureBundleWriter) startWithoutMedia(readyAt time.Time) error {
	return w.do(func(ctx context.Context) error {
		if err := w.attempt.emitReadyAt(ctx, true, readyAt); err != nil {
			return err
		}
		w.setOrigin(readyAt)
		return nil
	})
}

func (w *captureBundleWriter) notePlan(plan captureplan.Plan) error {
	return w.do(func(context.Context) error { return w.observePlan(plan) })
}

// applyTracks makes readers the recorded track set. firstPacketAt holds the anchors of the capture's first readers.
func (w *captureBundleWriter) applyTracks(plan captureplan.Plan, readers map[string]CaptureMediaTrack, now time.Time, firstPacketAt map[string]time.Time) error {
	return w.do(func(ctx context.Context) error {
		if err := w.reconcileTracks(ctx, plan, readers, now); err != nil {
			return err
		}
		w.startAt(firstPacketAt)
		return nil
	})
}

// checkpoint records that no media came up to at, or up to the oldest media that is still held.
func (w *captureBundleWriter) checkpoint(at time.Time) error {
	if w.queue != nil {
		at = w.queue.hold.writtenUpTo(at)
	}
	return w.do(func(ctx context.Context) error { return w.checkpointNoRTP(ctx, at) })
}

// endMedia records that the media ended for good at now.
func (w *captureBundleWriter) endMedia(now time.Time) error {
	return w.do(func(ctx context.Context) error { return w.addTerminalGapWithContext(ctx, now) })
}

// takePackets writes a batch the API has just confirmed against plan. A reader's failure ends the batch and is returned
// at once: the media before it is still written.
func (w *captureBundleWriter) takePackets(batch []captureRuntimeEvent, plan captureplan.Plan) error {
	var bytes int64
	for index, event := range batch {
		if event.err != nil {
			if err := w.takePackets(batch[:index], plan); err != nil {
				return err
			}
			if err := w.endMedia(w.attempt.config.Now()); err != nil {
				return err
			}
			return event.err
		}
		bytes += event.heldBytes()
	}
	return w.doHolding(bytes, func(ctx context.Context) error {
		for _, event := range batch {
			if err := w.attempt.consumeAuthorizedPacket(ctx, w, event, plan); err != nil {
				return err
			}
		}
		return nil
	}, func() {
		for _, event := range batch {
			releaseCaptureRTP(event.track, event.packet)
		}
	})
}
