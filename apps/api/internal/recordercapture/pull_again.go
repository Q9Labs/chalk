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

// PullAgain closes tracks that sent nothing and pulls them anew. The tracks come
// back with other MIDs, and every other track goes on undisturbed. After an error
// the tracks stay in the snapshot as they were, so no plan has to pull them, and the
// next PullAgain starts over.
func (c *Coordinator) PullAgain(ctx context.Context, tracks []captureplane.PulledCaptureTrack) (Snapshot, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.ready(); err != nil {
		return Snapshot{}, err
	}
	closing := make([]captureplane.PulledCaptureTrack, 0, len(tracks))
	for _, track := range tracks {
		// The MID is another one when the last PullAgain failed after its pull.
		if pulled, ok := c.tracks[trackKey(track.CaptureTrack)]; ok {
			closing = append(closing, pulled)
		}
	}
	if len(closing) == 0 || c.pulledAgain+len(closing) > maxPullsAgain {
		return c.snapshotLocked(), nil
	}
	c.pulledAgain += len(closing)
	revision, phase := c.plan.Revision(), fmt.Sprintf("again-%d", c.pulledAgain)
	metadata := c.authority.metadata(revision, captureplane.OperationCloseCaptureTracks, stableIdempotencyKey(c.authority.CaptureEpoch, revision, captureplane.OperationCloseCaptureTracks, phase))
	if err := c.executeCloseTracks(ctx, metadata, c.connection.ConnectionReference, closing); err != nil {
		return Snapshot{}, fmt.Errorf("close silent capture tracks: %w", err)
	}
	if err := c.pullClosed(ctx, closing, phase); err != nil {
		return Snapshot{}, fmt.Errorf("pull silent capture tracks: %w", err)
	}
	return c.snapshotLocked(), nil
}

// pullClosed pulls the tracks that PullAgain just closed.
func (c *Coordinator) pullClosed(ctx context.Context, closed []captureplane.PulledCaptureTrack, phase string) error {
	requested := make([]captureplane.CaptureTrack, 0, len(closed))
	for _, track := range closed {
		requested = append(requested, track.CaptureTrack)
	}
	requested, err := captureplane.CanonicalizeCaptureTracks(requested)
	if err != nil {
		return err
	}
	revision := c.plan.Revision()
	metadata := c.authority.metadata(revision, captureplane.OperationPullCaptureTracks, stableIdempotencyKey(c.authority.CaptureEpoch, revision, captureplane.OperationPullCaptureTracks, phase))
	pulled, err := c.executePull(ctx, metadata, c.connection.ConnectionReference, requested, nil)
	if err != nil {
		return err
	}
	if err := c.validatePulledTracks(pulled, metadata, requested); err != nil {
		return err
	}
	for _, track := range closed {
		delete(c.tracks, trackKey(track.CaptureTrack))
	}
	c.setActiveTracks(pulled.Tracks)
	c.retryUnavailable = c.retryUnavailable || len(pulled.Unavailable) > 0
	if err := c.peer.RegisterTracks(c.snapshotLocked().Tracks); err != nil {
		return fmt.Errorf("register capture tracks: %w", err)
	}
	return c.settleNegotiation(ctx, revision, c.connection.ConnectionReference, pulled.Negotiation, phase)
}

// PullAgain releases tracks that sent nothing and selects them anew, under other
// MIDs. After an error the tracks keep their MIDs.
func (c *TapCoordinator) PullAgain(_ context.Context, tracks []captureplane.PulledCaptureTrack) (Snapshot, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.ready(); err != nil {
		return Snapshot{}, err
	}
	before := c.tracks
	c.tracks = maps.Clone(before)
	for _, track := range tracks {
		delete(c.tracks, trackKey(track.CaptureTrack))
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
