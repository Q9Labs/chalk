package recorderworker

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

const (
	// captureBindSettle lets the tracks of one call that start together bind
	// together, because each later attach closes a bundle.
	captureBindSettle = 250 * time.Millisecond
	captureBindPoll   = 10 * time.Millisecond
)

// errCaptureTrackSilent marks a planned MID that sent no RTP before the wait ended.
var errCaptureTrackSilent = errors.New("capture track sent no RTP")

// bindTracks binds the planned tracks that already send and returns the rest in
// missing. No bound track waits for another one: its packets would queue unread
// meanwhile, and a camera that never starts would cost everyone else's media.
//
// When recording is false nothing is read yet, so bindTracks waits for the first
// track, and fails if none comes before ctx ends: the pull itself is broken.
func (a *PionCaptureAttempt) bindTracks(ctx context.Context, tracks []captureplane.PulledCaptureTrack, recording bool) (map[string]CaptureMediaTrack, []captureplane.PulledCaptureTrack, error) {
	bound := make(map[string]CaptureMediaTrack, len(tracks))
	missing, err := a.bindReadyTracks(ctx, tracks, bound)
	if err != nil || recording || len(missing) == 0 {
		return bound, missing, err
	}
	poll := time.NewTicker(captureBindPoll)
	defer poll.Stop()
	var settled <-chan time.Time
	for waiting := true; waiting && len(missing) > 0; {
		if settled == nil && len(bound) > 0 {
			settled = time.After(captureBindSettle)
		}
		select {
		case <-ctx.Done():
			waiting = false
		case <-settled:
			waiting = false
		case <-poll.C:
		}
		// The scan also runs after the wait ends, for a track that came just then.
		if missing, err = a.bindReadyTracks(ctx, missing, bound); err != nil {
			return nil, nil, err
		}
	}
	if len(bound) == 0 {
		return nil, nil, fmt.Errorf("wait for capture MID %s: %w: %w", missing[0].MID, errCaptureTrackSilent, ctx.Err())
	}
	return bound, missing, nil
}

// bindReadyTracks adds the tracks that are bound right now to bound and returns
// the others.
func (a *PionCaptureAttempt) bindReadyTracks(ctx context.Context, tracks []captureplane.PulledCaptureTrack, bound map[string]CaptureMediaTrack) ([]captureplane.PulledCaptureTrack, error) {
	now, cancel := context.WithDeadline(ctx, time.Unix(0, 0))
	defer cancel()
	var missing []captureplane.PulledCaptureTrack
	for _, expected := range tracks {
		track, err := a.bindTrack(now, expected)
		switch {
		case err == nil:
			bound[string(expected.MID)] = track
		case errors.Is(err, errCaptureTrackSilent):
			missing = append(missing, expected)
		default:
			return nil, err
		}
	}
	return missing, nil
}

// bindTrack waits for one MID's first packet. It wraps errCaptureTrackSilent only
// when the wait itself ran out while the attempt is still live.
func (a *PionCaptureAttempt) bindTrack(ctx context.Context, expected captureplane.PulledCaptureTrack) (CaptureMediaTrack, error) {
	track, err := a.peer.WaitForTrack(ctx, expected.MID)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, fmt.Errorf("wait for capture MID %s: %w: %w", expected.MID, errCaptureTrackSilent, err)
		}
		return nil, fmt.Errorf("wait for capture MID %s: %w", expected.MID, err)
	}
	if track == nil || track.MID() != expected.MID {
		return nil, fmt.Errorf("%w: expected MID %s", ErrInvalidCaptureAttempt, expected.MID)
	}
	identity := track.CaptureTrack()
	if identity.MID != expected.MID || identity.TrackReference != expected.TrackReference || identity.OwnerReference != expected.OwnerReference {
		return nil, fmt.Errorf("%w: capture MID %s identity changed", ErrInvalidCaptureAttempt, expected.MID)
	}
	if err := validateCaptureCodec(expected.Kind, track.Codec()); err != nil {
		return nil, fmt.Errorf("capture MID %s: %w", expected.MID, err)
	}
	if expected.Kind == captureplane.TrackKindVideo {
		if err := a.peer.RequestKeyFrame(expected.MID); err != nil {
			return nil, fmt.Errorf("request keyframe for capture MID %s: %w", expected.MID, err)
		}
	}
	return track, nil
}

// recordingAny reports whether one of the planned tracks is already read or has
// a late wait of its own.
func recordingAny(planned []captureplane.PulledCaptureTrack, readers map[string]CaptureMediaTrack, late *lateTrackWatch) bool {
	return slices.ContainsFunc(planned, func(track captureplane.PulledCaptureTrack) bool {
		if entry, ok := late.watching[string(track.MID)]; ok && entry.track == track {
			return true
		}
		reader, ok := readers[string(track.MID)]
		return ok && reader.CaptureTrack() == track
	})
}
