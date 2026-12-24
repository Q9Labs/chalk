package recorderworker

import (
	"context"
	"log/slog"
	"slices"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/recordercapture"
)

// pullSilent pulls every track that is due again. It holds the plans that come
// meanwhile, and the end of the Recording stops it at once.
func (w *lateTrackWatch) pullSilent(events <-chan capturePlanEvent) {
	// A plan may have ended a track's wait since it was due.
	again := slices.DeleteFunc(w.silent, func(track captureplane.PulledCaptureTrack) bool {
		entry := w.watching[string(track.MID)]
		return entry == nil || entry.track != track
	})
	if w.silent = nil; len(again) == 0 {
		return
	}
	w.pulling = true
	w.run(lateTrackResult{again: again}, func(result *lateTrackResult) {
		ctx, cancel := context.WithTimeout(w.ctx, silentTrackPullLimit)
		defer cancel()
		done := make(chan struct{})
		go func() {
			defer close(done)
			defer func() {
				if recover() != nil {
					result.err = capturePanicError()
				}
			}()
			result.snapshot, result.err = w.pullTracks(ctx, again)
		}()
		for {
			select {
			case <-done:
				return
			case event := <-events:
				result.held = append(result.held, event)
				if event.err != nil || !event.checkpointNoRTP && event.plan.StopState() != captureplan.StopStateRunning {
					cancel()
				}
			}
		}
	})
}

func (w *lateTrackWatch) pullTracks(ctx context.Context, again []captureplane.PulledCaptureTrack) (recordercapture.Snapshot, error) {
	// One that started since its wait ended keeps its pull, and binds next.
	silent, err := w.attempt.bindReadyTracks(ctx, again, map[string]CaptureMediaTrack{})
	if err != nil {
		return recordercapture.Snapshot{}, err
	}
	return w.attempt.coordinator.PullAgain(ctx, silent)
}

// pulledAgain goes on waiting for the tracks under the MIDs they have now. A pull
// that failed costs nobody else anything and is tried again when it is next due.
func (w *lateTrackWatch) pulledAgain(result lateTrackResult) {
	w.pulling = false
	w.held = make(chan capturePlanEvent, len(result.held))
	for _, event := range result.held {
		w.held <- event
	}
	for _, track := range result.again {
		entry := w.watching[string(track.MID)]
		if entry == nil || entry.track != track {
			continue
		}
		delete(w.watching, string(track.MID))
		entry.pulls++
		attributes := []any{
			"event", "recording.capture_track_pending", "mid", string(track.MID), "kind", string(track.Kind), "source", string(track.Source),
			"try", entry.pulls, "waited_ms", w.attempt.config.Now().Sub(entry.since).Milliseconds(),
		}
		pulled := result.err != nil
		for _, next := range result.snapshot.Tracks {
			if next.CaptureTrack == track.CaptureTrack {
				attributes = append(attributes, "pulled_again", next.MID != track.MID)
				entry.track, pulled = next, true
			}
		}
		if result.err != nil {
			attributes = append(attributes, "pulled_again", false, "error", result.err)
		}
		slog.WarnContext(w.ctx, "recording capture track still sends nothing; pulled it again", attributes...)
		// A track the snapshot lacks is not published now. The coordinator pulls it
		// when it is, and then it is missing anew.
		if pulled {
			w.wait(entry)
		}
	}
}
