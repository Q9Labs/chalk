package recordercapture

import (
	"context"
	"fmt"
	"maps"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

// maxPullsAgain bounds how often one connection closes a silent track to pull it
// again. The SFU keeps the media section of every track it ever sent there, 288 at
// most, and the people who still join or unmute need theirs.
const maxPullsAgain = 96

// pullsAgain is what a Coordinator remembers of the tracks it pulled again.
type pullsAgain struct {
	count int
	open  *pullAgain // began, and did not get through yet
	// The last offer that the peer answered. An answer that is sent again must be the
	// same one.
	offer    captureplane.ProviderReference
	answered captureplane.Description
}

// pullAgain is one try. The API takes one connection's commands in order and lets
// none past one that is unfinished, such as a command that its caller gave up. So
// whatever comes next sends a try's commands again first, under the same keys. The
// API then finishes them, or repeats the results it has.
type pullAgain struct {
	revision captureplane.PlanRevision
	phase    string
	tracks   []captureplane.PulledCaptureTrack
	closed   bool
}

// PullAgain closes tracks that sent nothing and pulls them anew. The tracks come
// back with other MIDs, and every other track goes on undisturbed. A track that has
// another MID by now is left alone. After an error the tracks stay in the snapshot
// as they were, so no plan has to pull them, and the next call goes on with them.
func (c *Coordinator) PullAgain(ctx context.Context, tracks []captureplane.PulledCaptureTrack) (Snapshot, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.ready(); err != nil {
		return Snapshot{}, err
	}
	c.finishPullAgain(ctx)
	if err := ctx.Err(); err != nil {
		return Snapshot{}, err
	}
	var silent []captureplane.PulledCaptureTrack
	for _, track := range tracks {
		if c.tracks[trackKey(track.CaptureTrack)] == track {
			silent = append(silent, track)
		}
	}
	if len(silent) == 0 || c.again.count+len(silent) > maxPullsAgain {
		return c.snapshotLocked(), nil
	}
	c.again.count += len(silent)
	c.again.open = &pullAgain{revision: c.plan.Revision(), phase: fmt.Sprintf("again-%d", c.again.count), tracks: silent}
	if err := c.runPullAgain(ctx); err != nil {
		return Snapshot{}, err
	}
	return c.snapshotLocked(), nil
}

// finishPullAgain gets an earlier try through. When the API refuses it for good,
// nothing is left of it to wait for. When the API fails still, the caller's own
// command finds that out.
func (c *Coordinator) finishPullAgain(ctx context.Context) {
	if c.again.open != nil && c.runPullAgain(ctx) != nil && ctx.Err() == nil {
		c.again.open = nil
	}
}

// finishClosing gets an earlier try's close through, the one command that also
// holds up the end of the connection.
func (c *Coordinator) finishClosing(ctx context.Context) {
	if try := c.again.open; try != nil && !try.closed {
		_ = c.closeSilent(ctx, try)
	}
}

func (c *Coordinator) runPullAgain(ctx context.Context) error {
	try := c.again.open
	if !try.closed {
		if err := c.closeSilent(ctx, try); err != nil {
			return fmt.Errorf("close silent capture tracks: %w", err)
		}
	}
	if err := c.pullSilent(ctx, try); err != nil {
		return fmt.Errorf("pull silent capture tracks: %w", err)
	}
	c.again.open = nil
	return nil
}

func (c *Coordinator) closeSilent(ctx context.Context, try *pullAgain) error {
	metadata := c.authority.metadata(try.revision, captureplane.OperationCloseCaptureTracks, stableIdempotencyKey(c.authority.CaptureEpoch, try.revision, captureplane.OperationCloseCaptureTracks, try.phase))
	err := c.executeCloseTracks(ctx, metadata, c.connection.ConnectionReference, try.tracks)
	try.closed = err == nil
	return err
}

func (c *Coordinator) pullSilent(ctx context.Context, try *pullAgain) error {
	requested := make([]captureplane.CaptureTrack, 0, len(try.tracks))
	for _, track := range try.tracks {
		requested = append(requested, track.CaptureTrack)
	}
	requested, err := captureplane.CanonicalizeCaptureTracks(requested)
	if err != nil {
		return err
	}
	metadata := c.authority.metadata(try.revision, captureplane.OperationPullCaptureTracks, stableIdempotencyKey(c.authority.CaptureEpoch, try.revision, captureplane.OperationPullCaptureTracks, try.phase))
	pulled, err := c.executePull(ctx, metadata, c.connection.ConnectionReference, requested, nil)
	if err != nil {
		return err
	}
	if err := c.validatePulledTracks(pulled, metadata, requested); err != nil {
		return err
	}
	remaining := tracksWithout(c.tracks, try.tracks)
	if err := c.peer.RegisterTracks(append(remaining, pulled.Tracks...)); err != nil {
		return fmt.Errorf("register capture tracks: %w", err)
	}
	if err := c.settleNegotiation(ctx, try.revision, c.connection.ConnectionReference, pulled.Negotiation, try.phase); err != nil {
		return err
	}
	for _, track := range try.tracks {
		delete(c.tracks, trackKey(track.CaptureTrack))
	}
	c.setActiveTracks(pulled.Tracks)
	c.retryUnavailable = c.retryUnavailable || len(pulled.Unavailable) > 0
	return nil
}

// answer lets peer answer an offer once.
func (p *pullsAgain) answer(ctx context.Context, peer PeerPort, offer captureplane.Negotiation) (captureplane.Description, error) {
	if !offer.ID.IsZero() && offer.ID == p.offer {
		return p.answered, nil
	}
	answer, err := peer.AnswerRemoteOffer(ctx, offer)
	if err == nil {
		p.offer, p.answered = offer.ID, answer
	}
	return answer, err
}

// PullAgain releases tracks that sent nothing and selects them anew, under other
// MIDs. A track that has another MID by now is left alone. After an error the tracks
// keep their MIDs.
func (c *TapCoordinator) PullAgain(_ context.Context, tracks []captureplane.PulledCaptureTrack) (Snapshot, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.ready(); err != nil {
		return Snapshot{}, err
	}
	before := c.tracks
	c.tracks = maps.Clone(before)
	for _, track := range tracks {
		if key := trackKey(track.CaptureTrack); c.tracks[key] == track {
			delete(c.tracks, key)
		}
	}
	snapshot, err := c.selectLocked(c.plan)
	if err != nil {
		c.tracks = before
		// The peer dropped the old MIDs, and a wait for one it does not know would end
		// the attempt. If the socket is gone, that wait reports it.
		_ = c.peer.RegisterTracks(sortedTracks(before))
		return Snapshot{}, err
	}
	return snapshot, nil
}
