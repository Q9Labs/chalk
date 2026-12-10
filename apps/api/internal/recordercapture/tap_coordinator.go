package recordercapture

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"sync"
	"time"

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

	authority    AttemptAuthority
	peer         TapPeer
	now          func() time.Time
	bootstrapped bool
	closed       bool
	plan         captureplan.Plan
	tracks       map[string]captureplane.PulledCaptureTrack
}

func NewTapCoordinator(authority AttemptAuthority, peer TapPeer, config Config) (*TapCoordinator, error) {
	if peer == nil {
		return nil, fmt.Errorf("%w: tap peer is required", ErrInvalidAuthority)
	}
	now := config.now()
	if err := authority.validateAttemptAt(now().UTC()); err != nil {
		return nil, err
	}
	return &TapCoordinator{authority: authority, peer: peer, now: now, tracks: map[string]captureplane.PulledCaptureTrack{}}, nil
}

// Bootstrap selects the initial plan's tracks. A repeat of the bootstrap plan
// is idempotent and a newer plan reconciles, as with Coordinator.
func (c *TapCoordinator) Bootstrap(_ context.Context, plan captureplan.Plan) (Snapshot, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.admitLocked(plan); err != nil {
		return Snapshot{}, err
	}
	if c.bootstrapped {
		if plan.Revision() > c.plan.Revision() {
			return c.selectLocked(plan)
		}
		if plan.Revision() == c.plan.Revision() && stringFingerprint(c.plan) == stringFingerprint(plan) {
			return c.snapshotLocked(), nil
		}
		return Snapshot{}, staleOrConflict(c.plan, plan)
	}
	if plan.Revision() != captureplane.PlanRevision(c.authority.Envelope.InitialPlanRevision) {
		return Snapshot{}, fmt.Errorf("%w: bootstrap revision %d", ErrStalePlan, plan.Revision())
	}
	return c.selectLocked(plan)
}

// Reconcile replaces the selection with a newer plan's tracks.
func (c *TapCoordinator) Reconcile(_ context.Context, plan captureplan.Plan) (Snapshot, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.admitLocked(plan); err != nil {
		return Snapshot{}, err
	}
	if !c.bootstrapped {
		return Snapshot{}, ErrNotBootstrapped
	}
	switch {
	case plan.Revision() < c.plan.Revision():
		return Snapshot{}, ErrStalePlan
	case plan.Revision() > c.plan.Revision():
		return c.selectLocked(plan)
	case stringFingerprint(c.plan) != stringFingerprint(plan):
		return Snapshot{}, ErrPlanConflict
	default:
		return c.snapshotLocked(), nil
	}
}

func (c *TapCoordinator) Snapshot() (Snapshot, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return Snapshot{}, ErrCaptureClosed
	}
	if !c.bootstrapped {
		return Snapshot{}, ErrNotBootstrapped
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

func (c *TapCoordinator) admitLocked(plan captureplan.Plan) error {
	if c.closed {
		return ErrCaptureClosed
	}
	if c.authority.EndsAt().IsZero() || !c.now().UTC().Before(c.authority.EndsAt()) {
		return ErrDeadlineExpired
	}
	return c.authority.adoptPlan(plan)
}

func (c *TapCoordinator) selectLocked(plan captureplan.Plan) (Snapshot, error) {
	desired, err := tracksForPlan(plan)
	if err != nil {
		return Snapshot{}, err
	}
	tracks := make(map[string]captureplane.PulledCaptureTrack, len(desired))
	for _, track := range desired {
		tracks[trackKey(track)] = captureplane.PulledCaptureTrack{CaptureTrack: track, MID: tapMID(track)}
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

// tapMID names a tapped track the way a provider MID names a pulled one. It
// changes with anything that makes the track a different capture (owner, track,
// Participant generation, source, kind or layer), so the attempt rebinds it.
func tapMID(track captureplane.CaptureTrack) captureplane.ProviderReference {
	digest := sha256.Sum256(fmt.Appendf(nil, "%s\x00%s\x00%s\x00%s", trackKey(track), track.OwnerReference, track.TrackReference, track.RequestedLayer))
	return captureplane.ProviderReference("tap-" + hex.EncodeToString(digest[:8]))
}
