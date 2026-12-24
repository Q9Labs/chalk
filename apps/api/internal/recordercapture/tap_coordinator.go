package recordercapture

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"sync"

	"github.com/q9labs/chalk/apps/api/internal/captureplan"
	"github.com/q9labs/chalk/apps/api/internal/captureplane"
	"github.com/q9labs/chalk/apps/api/internal/capturesignaling"
)

// TapPeer is the SFU's node-local capture tap as the coordinator sees it: a
// track selection, with no connection to create and no SDP to negotiate.
type TapPeer interface {
	RegisterTracks([]captureplane.PulledCaptureTrack) error
}

// TapCoordinator runs one attempt over the local capture tap. It applies the
// same server-issued plans under the same authority, deadline and lease as
// Coordinator, but sends no signaling: the tap names publisher tracks
// directly, so every planned track is selected at once and the peer binds it
// when its publication's media arrives.
type TapCoordinator struct {
	mu sync.Mutex
	planGate

	peer   TapPeer
	tracks map[string]captureplane.PulledCaptureTrack
	// selections counts the tracks selected so far, for tapMID.
	selections uint64
}

func NewTapCoordinator(authority AttemptAuthority, peer TapPeer, config Config) (*TapCoordinator, error) {
	if peer == nil {
		return nil, fmt.Errorf("%w: tap peer is required", ErrInvalidAuthority)
	}
	now := config.now()
	if err := authority.validateAttemptAt(now().UTC()); err != nil {
		return nil, err
	}
	return &TapCoordinator{planGate: planGate{authority: authority, now: now}, peer: peer, tracks: map[string]captureplane.PulledCaptureTrack{}}, nil
}

// Bootstrap selects the initial plan's tracks. A repeat of the bootstrap plan
// is idempotent and a newer plan reconciles, as with Coordinator.
func (c *TapCoordinator) Bootstrap(_ context.Context, plan captureplan.Plan) (Snapshot, error) {
	return c.apply(plan, true)
}

// Reconcile replaces the selection with a newer plan's tracks.
func (c *TapCoordinator) Reconcile(_ context.Context, plan captureplan.Plan) (Snapshot, error) {
	return c.apply(plan, false)
}

func (c *TapCoordinator) apply(plan captureplan.Plan, bootstrap bool) (Snapshot, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	replay, err := c.admit(plan, bootstrap)
	switch {
	case err != nil:
		return Snapshot{}, err
	case replay:
		return c.snapshotLocked(), nil
	default:
		return c.selectLocked(plan)
	}
}

func (c *TapCoordinator) Snapshot() (Snapshot, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.ready(); err != nil {
		return Snapshot{}, err
	}
	return c.snapshotLocked(), nil
}

// Close ends the selection. The tap has no provider connection to retire; the
// attempt closes the peer, which stops the tap on the SFU.
func (c *TapCoordinator) Close(context.Context, bool) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closed = true
	c.tracks = map[string]captureplane.PulledCaptureTrack{}
	return nil
}

func (c *TapCoordinator) RenewLease(lease capturesignaling.WorkerLease) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.authority.renewLease(lease, c.now())
}

func (c *TapCoordinator) selectLocked(plan captureplan.Plan) (Snapshot, error) {
	desired, err := tracksForPlan(plan)
	if err != nil {
		return Snapshot{}, err
	}
	tracks := make(map[string]captureplane.PulledCaptureTrack, len(desired))
	for _, track := range desired {
		key := trackKey(track)
		selected, ok := c.tracks[key]
		if !ok || selected.CaptureTrack != track {
			c.selections++
			selected = captureplane.PulledCaptureTrack{CaptureTrack: track, MID: tapMID(track, c.selections)}
		}
		tracks[key] = selected
	}
	if err := c.peer.RegisterTracks(sortedTracks(tracks)); err != nil {
		return Snapshot{}, fmt.Errorf("select local capture tap tracks: %w", err)
	}
	c.tracks = tracks
	c.plan = plan
	c.bootstrapped = true
	return c.snapshotLocked(), nil
}

func (c *TapCoordinator) snapshotLocked() Snapshot {
	return Snapshot{PlanRevision: c.plan.Revision(), Tracks: sortedTracks(c.tracks)}
}

// tapMID names a tapped track the way a provider MID names a pulled one. A track
// that changed (owner, track, Participant generation, source, kind or layer) or
// left the plan and came back, as a mute does, is a different capture with a new
// MID. The attempt then rebinds it even when it never saw the plan in between.
func tapMID(track captureplane.CaptureTrack, selection uint64) captureplane.ProviderReference {
	digest := sha256.Sum256(fmt.Appendf(nil, "%s\x00%s\x00%s\x00%s\x00%d", trackKey(track), track.OwnerReference, track.TrackReference, track.RequestedLayer, selection))
	return captureplane.ProviderReference("tap-" + hex.EncodeToString(digest[:8]))
}
