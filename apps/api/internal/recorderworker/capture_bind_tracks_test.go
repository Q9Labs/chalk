package recorderworker

import (
	"context"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

// lastMomentPeer has each track ready only once the bind's own wait has ended.
type lastMomentPeer struct {
	captureTestPeer
	readyAt time.Time
	tracks  map[captureplane.ProviderReference]CaptureMediaTrack
}

func (p *lastMomentPeer) WaitForTrack(_ context.Context, mid captureplane.ProviderReference) (CaptureMediaTrack, error) {
	if track := p.tracks[mid]; track != nil && !time.Now().Before(p.readyAt) {
		return track, nil
	}
	return nil, context.DeadlineExceeded
}

// A track that starts as the wait for the first one ends is recorded, and one
// that stays silent is reported missing so its late wait can begin.
func TestBindTracksKeepsATrackThatStartsAsTheWaitEnds(t *testing.T) {
	taps := &LocalTapPeer{pool: newLocalTapPacketPool()}
	silent, first := tapTimingTrack(t, "0", "alice-microphone"), tapTimingTrack(t, "1", "bob-microphone")
	track, err := taps.newTrack(first)
	if err != nil {
		t.Fatal(err)
	}
	track.codec = "opus"
	const wait = captureBindPoll / 2
	peer := &lastMomentPeer{readyAt: time.Now().Add(wait), tracks: map[captureplane.ProviderReference]CaptureMediaTrack{first.MID: track}}
	ctx, cancel := context.WithDeadline(t.Context(), peer.readyAt)
	defer cancel()

	bound, missing, err := (&PionCaptureAttempt{peer: peer}).bindTracks(ctx, []captureplane.PulledCaptureTrack{silent, first}, false)
	if err != nil || bound[string(first.MID)] != CaptureMediaTrack(track) {
		t.Fatalf("bound %v, err %v: the track that started was dropped", bound, err)
	}
	if len(missing) != 1 || missing[0] != silent {
		t.Fatalf("missing %v, want the silent track", missing)
	}
}
