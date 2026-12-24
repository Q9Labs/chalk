package recordercapture

import (
	"context"
	"fmt"

	"github.com/q9labs/chalk/apps/api/internal/captureplane"
)

// maxPullsAgain bounds how often one connection closes a silent track to pull it
// again. The SFU keeps the media section of every track it ever sent there, 288 at
// most, and the people who still join or unmute need theirs.
const maxPullsAgain = 96

// PullAgain closes tracks that sent nothing and pulls them anew. The tracks come
// back with other MIDs, and every other track goes on undisturbed. An error leaves
// them closed: the next PullAgain or Reconcile pulls them.
func (c *Coordinator) PullAgain(ctx context.Context, tracks []captureplane.PulledCaptureTrack) (Snapshot, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.ready(); err != nil {
		return Snapshot{}, err
	}
	closing := make([]captureplane.PulledCaptureTrack, 0, len(tracks))
	for _, track := range tracks {
		if c.tracks[trackKey(track.CaptureTrack)] == track {
			closing = append(closing, track)
		}
	}
	if c.pulledAgain+len(closing) > maxPullsAgain {
		return c.snapshotLocked(), nil
	}
	if len(closing) > 0 {
		c.pulledAgain += len(closing)
		revision := c.plan.Revision()
		metadata := c.authority.metadata(revision, captureplane.OperationCloseCaptureTracks, stableIdempotencyKey(c.authority.CaptureEpoch, revision, captureplane.OperationCloseCaptureTracks, fmt.Sprintf("again-%d", c.pulledAgain)))
		if err := c.executeCloseTracks(ctx, metadata, c.connection.ConnectionReference, closing); err != nil {
			return Snapshot{}, fmt.Errorf("close silent capture tracks: %w", err)
		}
		for _, track := range closing {
			delete(c.tracks, trackKey(track.CaptureTrack))
		}
	}
	snapshot, err := c.reconcileLocked(ctx, c.plan)
	if err != nil {
		// The same key would only bring the same failure back.
		c.pullAttempt++
		return Snapshot{}, fmt.Errorf("pull silent capture tracks: %w", err)
	}
	return snapshot, nil
}

// PullAgain releases tracks that sent nothing and selects them anew, under other
// MIDs.
func (c *TapCoordinator) PullAgain(_ context.Context, tracks []captureplane.PulledCaptureTrack) (Snapshot, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.ready(); err != nil {
		return Snapshot{}, err
	}
	for _, track := range tracks {
		if key := trackKey(track.CaptureTrack); c.tracks[key] == track {
			delete(c.tracks, key)
		}
	}
	return c.selectLocked(c.plan)
}
