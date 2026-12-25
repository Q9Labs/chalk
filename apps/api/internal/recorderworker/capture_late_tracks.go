package recorderworker

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

// lateTrackWatch waits for planned MIDs that sent no RTP yet, so no track waits
// for another. Each MID has its own wait that starts when it is first missing and
// ends when the track sends or leaves the plan, however long that takes: a camera
// that sends nothing costs no attempt, and one that starts late is recorded.
// Waiting on the first packet itself, not on a checkpoint, starts the reader the
// moment the track arrives, so the late track keeps its true place on the
// Recording's clock.
type lateTrackWatch struct {
	attempt  *PionCaptureAttempt
	ctx      context.Context
	results  chan lateTrackResult
	watching map[string]*lateTrackEntry
	// delivered is set once any track sent something on this connection.
	delivered bool
}

type lateTrackEntry struct {
	track   captureplane.PulledCaptureTrack
	since   time.Time
	logNext time.Duration // the silence that the log says next
	cancel  context.CancelFunc
}

type lateTrackResult struct {
	track captureplane.PulledCaptureTrack
	bound CaptureMediaTrack
	err   error
}

const (
	// silentTrackLogEvery is how often the log repeats that a track is silent, in
	// SilentTrackWait: once a minute.
	silentTrackLogEvery = 6
	// A connection that delivered nothing at all is given up after 30 seconds in the
	// first attempt, twice as long in each one after it, and 10 minutes at most. A
	// Recording has ten attempts, and a person whose microphone is on and sends
	// nothing must not use them up.
	silentConnectionWait = 3
	silentConnectionMax  = 60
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
			entry := &lateTrackEntry{track: track, since: since, logNext: w.attempt.config.SilentTrackWait}
			w.watching[string(track.MID)] = entry
			w.wait(entry)
		}
	}
}

// wait lets a goroutine wait for entry's track until it sends, or until its silence
// is to be looked at.
func (w *lateTrackWatch) wait(entry *lateTrackEntry) {
	look := entry.logNext
	if w.provesConnection(entry) {
		look = min(look, w.connectionWait())
	}
	ctx, cancel := context.WithTimeout(w.ctx, look-w.silence(entry))
	entry.cancel = cancel
	result := lateTrackResult{track: entry.track}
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
		result.bound, result.err = w.attempt.bindTrack(ctx, result.track)
	}()
}

func (w *lateTrackWatch) silence(entry *lateTrackEntry) time.Duration {
	return w.attempt.config.Now().Sub(entry.since)
}

// provesConnection reports whether entry's silence can mean that the connection is
// dead. A microphone that is on normally sends even when its owner says nothing,
// and a camera or a screen may not.
func (w *lateTrackWatch) provesConnection(entry *lateTrackEntry) bool {
	return !w.delivered && entry.track.Source == captureplane.TrackSourceMicrophone
}

func (w *lateTrackWatch) connectionWait() time.Duration {
	units := silentConnectionWait
	for attempt := 1; attempt < w.attempt.authority.AttemptCount && units < silentConnectionMax; attempt++ {
		units *= 2
	}
	return time.Duration(min(units, silentConnectionMax)) * w.attempt.config.SilentTrackWait
}

// stillSilent looks at a track whose wait ran out, and goes on waiting for it unless
// the connection is dead.
func (w *lateTrackWatch) stillSilent(entry *lateTrackEntry) error {
	silence := w.silence(entry)
	if w.provesConnection(entry) && silence >= w.connectionWait() {
		// It may have started since its wait ended, and then it binds next.
		silent, err := w.attempt.bindReadyTracks(w.ctx, []captureplane.PulledCaptureTrack{entry.track}, map[string]CaptureMediaTrack{})
		if err != nil {
			return err
		}
		if len(silent) > 0 {
			return errCaptureConnectionSilent
		}
	}
	if silence >= entry.logNext {
		slog.WarnContext(w.ctx, "recording capture track sends nothing; attaching it if media starts",
			"event", "recording.capture_track_pending", "mid", string(entry.track.MID), "kind", string(entry.track.Kind), "source", string(entry.track.Source),
			"waited_s", int64(silence.Seconds()))
		entry.logNext = silence + silentTrackLogEvery*w.attempt.config.SilentTrackWait
	}
	w.wait(entry)
	return nil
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

// handle applies one wait result. It returns the bound track when the MID
// attached, and an error only when the attempt must fail.
func (w *lateTrackWatch) handle(result lateTrackResult) (CaptureMediaTrack, error) {
	mid := string(result.track.MID)
	entry, ok := w.watching[mid]
	if !ok || entry.track != result.track {
		return nil, nil
	}
	entry.cancel()
	if errors.Is(result.err, errCaptureTrackSilent) {
		return nil, w.stillSilent(entry)
	}
	delete(w.watching, mid)
	waitedMS := w.silence(entry).Milliseconds()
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
