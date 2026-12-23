package recorderworker

import (
	"context"
	"slices"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
)

// The capture loop hands the writer its work through these methods. With a queue they return at once and a failure
// reaches the loop through queue.failed; without one the work runs in place.

func (w *captureBundleWriter) do(run func(context.Context) error) error {
	if w.queue != nil {
		w.queue.put(run)
		return nil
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

// checkpoint records that no media came between the last written and at.
func (w *captureBundleWriter) checkpoint(at time.Time) error {
	return w.do(func(ctx context.Context) error { return w.checkpointNoRTP(ctx, at) })
}

// endMedia records that the media ended for good at now.
func (w *captureBundleWriter) endMedia(now time.Time) error {
	return w.do(func(ctx context.Context) error { return w.addTerminalGapWithContext(ctx, now) })
}

// captureWriteBatch is how many packets give their room back together, once written.
const captureWriteBatch = 256

// takePackets writes media the API has confirmed. After an outage that is everything the capture held, so it goes to the
// queue in parts: the room of each is free as soon as it is written, and video can come back before all of it is.
func (w *captureBundleWriter) takePackets(confirmed []heldMedia) error {
	for media := range slices.Chunk(confirmed, captureWriteBatch) {
		batch := w.queue.hold.confirm(media)
		if err := w.do(func(ctx context.Context) error {
			media, wrote := w.queue.hold.begin(batch)
			defer wrote()
			defer clear(media) // the batches share one list, which would keep written media until the last batch is done
			for _, held := range media {
				if err := w.attempt.consumeAuthorizedPacket(ctx, w, held); err != nil {
					return err
				}
			}
			return nil
		}); err != nil {
			return err
		}
	}
	return nil
}
