package recorderworker

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/recordercapture"
)

// lateTrackWatch waits for planned MIDs that sent no RTP yet, so no track waits
// for another. Each MID has its own wait that starts when it is first missing and
// ends when the track sends or leaves the plan, however long that takes: a camera
// that sends nothing costs no attempt, and one that starts late is recorded.
// Waiting on the first packet itself, not on a checkpoint, starts the reader the
// moment the track arrives, so the late track keeps its true place on the
// Recording's clock.
//
// Silence can also mean that the pull itself is dead, so a silent track is pulled
// again from time to time. The attempt's loop owns the watch and goes on writing
// media meanwhile. It only holds plans back, because one connection takes one
// change at a time, and never for longer than silentTrackPullLimit.
type lateTrackWatch struct {
	attempt  *PionCaptureAttempt
	ctx      context.Context
	results  chan lateTrackResult
	watching map[string]*lateTrackEntry
	// delivered is set once any track sent something on this connection.
	delivered bool
	silent    []captureplane.PulledCaptureTrack // to be pulled again next
	pulling   bool
	held      chan capturePlanEvent // the plans that came while pulling
}

type lateTrackEntry struct {
	track  captureplane.PulledCaptureTrack
	since  time.Time
	pulls  int // how often the track was pulled again
	cancel context.CancelFunc
}

// lateTrackResult is how one track's wait ended, or how pulling again went.
type lateTrackResult struct {
	track captureplane.PulledCaptureTrack
	bound CaptureMediaTrack
	err   error

	again    []captureplane.PulledCaptureTrack
	snapshot recordercapture.Snapshot
	held     []capturePlanEvent
}

// silentTrackPulls are the times a silent track is pulled again, in SilentTrackWait:
// after 10, 30 and 60 seconds, then every two minutes.
var silentTrackPulls = []int{1, 3, 6}

const (
	silentTrackPullEvery = 12
	// silentTrackPullLimit is how long pulling again may take. Somebody who joins or
	// unmutes waits for it, so a control plane that hangs must not hold them longer.
	silentTrackPullLimit = 5 * time.Second
	// silentConnectionPulls is the pull a connection does not get when a microphone
	// is still silent and nothing else ever arrived either.
	silentConnectionPulls = 3
)

// errCaptureConnectionSilent ends an attempt whose connection is up and delivers
// nothing, so that the next attempt makes a new one.
var errCaptureConnectionSilent = errors.New("capture connection delivered no media although a microphone is planned")

func newLateTrackWatch(ctx context.Context, attempt *PionCaptureAttempt) *lateTrackWatch {
	return &lateTrackWatch{
		attempt: attempt, ctx: ctx, results: make(chan lateTrackResult, 16),
		watching: make(map[string]*lateTrackEntry),
	}
}

// plans is where the loop takes its next plan from. It pulls the tracks that are
// due again first, and there is no plan until that is done.
func (w *lateTrackWatch) plans(events <-chan capturePlanEvent) <-chan capturePlanEvent {
	if !w.pulling && len(w.held) == 0 && len(w.silent) > 0 {
		w.pullSilent(events)
	}
	switch {
	case w.pulling:
		return nil
	case len(w.held) > 0:
		return w.held
	default:
		return events
	}
}

// bindable returns the planned tracks the bind should wait for: those that are
// not waiting on a late first packet.
func (w *lateTrackWatch) bindable(planned []captureplane.PulledCaptureTrack) []captureplane.PulledCaptureTrack {
	bindable := make([]captureplane.PulledCaptureTrack, 0, len(planned))
	for _, track := range planned {
		if entry, ok := w.watching[string(track.MID)]; ok && entry.track == track {
			continue
		}
		bindable = append(bindable, track)
	}
	return bindable
}

// update drops watches whose binding left the plan, then starts a wait for each
// track that bound did not find. The wait counts from since.
func (w *lateTrackWatch) update(planned []captureplane.PulledCaptureTrack, bound captureTrackBindResult, since time.Time) {
	w.delivered = w.delivered || len(bound.tracks) > 0
	inPlan := make(map[string]captureplane.PulledCaptureTrack, len(planned))
	for _, track := range planned {
		inPlan[string(track.MID)] = track
	}
	for mid, entry := range w.watching {
		if track, ok := inPlan[mid]; !ok || track != entry.track {
			entry.cancel()
			delete(w.watching, mid)
		}
	}
	for _, track := range bound.missing {
		if _, ok := w.watching[string(track.MID)]; !ok {
			w.wait(&lateTrackEntry{track: track, since: since})
		}
	}
}

// wait lets a goroutine wait for entry's track until it sends or is to be pulled
// again.
func (w *lateTrackWatch) wait(entry *lateTrackEntry) {
	units := silentTrackPulls[len(silentTrackPulls)-1] + silentTrackPullEvery*(entry.pulls-len(silentTrackPulls)+1)
	if entry.pulls < len(silentTrackPulls) {
		units = silentTrackPulls[entry.pulls]
	}
	due := time.Duration(units)*w.attempt.config.SilentTrackWait - w.attempt.config.Now().Sub(entry.since)
	ctx, cancel := context.WithTimeout(w.ctx, due)
	entry.cancel = cancel
	track := entry.track
	w.watching[string(track.MID)] = entry
	w.run(lateTrackResult{track: track}, func(result *lateTrackResult) { result.bound, result.err = w.attempt.bindTrack(ctx, track) })
}

func (w *lateTrackWatch) run(result lateTrackResult, work func(*lateTrackResult)) {
	go func() {
		defer func() {
			if recover() != nil {
				result.err = capturePanicError()
			}
			select {
			case w.results <- result:
			case <-w.ctx.Done():
			}
		}()
		work(&result)
	}()
}

// pullSilent pulls every track that is due again. It holds the plans that come
// meanwhile, and the end of the Recording stops it at once.
func (w *lateTrackWatch) pullSilent(events <-chan capturePlanEvent) {
	again := w.silent
	w.pulling, w.silent = true, nil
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

// collect applies first and every other result that is already in, and returns
// the tracks that bound.
func (w *lateTrackWatch) collect(first lateTrackResult) ([]CaptureMediaTrack, error) {
	var bound []CaptureMediaTrack
	for result := first; ; {
		track, err := w.handle(result)
		if err != nil {
			return nil, err
		}
		if track != nil {
			bound = append(bound, track)
		}
		select {
		case result = <-w.results:
		default:
			return bound, nil
		}
	}
}

// handle applies one result. It returns the bound track when the MID
// attached, and an error only when the attempt must fail.
func (w *lateTrackWatch) handle(result lateTrackResult) (CaptureMediaTrack, error) {
	if len(result.again) > 0 {
		w.pulledAgain(result)
		return nil, w.ctx.Err()
	}
	mid := string(result.track.MID)
	entry, ok := w.watching[mid]
	if !ok || entry.track != result.track {
		return nil, nil
	}
	entry.cancel()
	if errors.Is(result.err, errCaptureTrackSilent) {
		if !w.delivered && entry.pulls+1 >= silentConnectionPulls && entry.track.Source == captureplane.TrackSourceMicrophone {
			// It may have started since its wait ended, and then it binds next.
			silent, err := w.attempt.bindReadyTracks(w.ctx, []captureplane.PulledCaptureTrack{entry.track}, map[string]CaptureMediaTrack{})
			if err != nil {
				return nil, err
			}
			if len(silent) > 0 {
				return nil, errCaptureConnectionSilent
			}
		}
		w.silent = append(w.silent, entry.track)
		return nil, nil
	}
	delete(w.watching, mid)
	waitedMS := w.attempt.config.Now().Sub(entry.since).Milliseconds()
	switch {
	case result.err == nil:
		w.delivered = true
		slog.InfoContext(w.ctx, "recording capture track sent its first RTP and is attached",
			"event", "recording.capture_track_attached", "mid", mid, "kind", string(result.track.Kind), "source", string(result.track.Source), "waited_ms", waitedMS)
		return result.bound, nil
	case w.ctx.Err() != nil:
		return nil, w.ctx.Err()
	default:
		return nil, result.err
	}
}

func (w *lateTrackWatch) stop() {
	for _, entry := range w.watching {
		entry.cancel()
	}
}
