package chalksfu

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

const (
	// placementHoldGeneration is the Participant generation a placement hold fences joins at. Every
	// Participant joins at generation 1 or later, so the hold refuses none of them.
	placementHoldGeneration = 1
	// placementHoldTimeout bounds the background hold request.
	placementHoldTimeout = 2 * time.Second
)

// holdPlacement asks the node to hold a new Episode at the size Place charged it: its booked size,
// or its first join for an unbooked class or a short placement. The node's reservedPackets, which
// every API replica and the window controller read, then counts the class from its placement, and
// this process stops charging it a second time. The SFU keeps the hold until that many Participants
// joined or ttl passed, whichever is first.
//
// The hold names no allocation generation, so it raises no retirement floor and the Episode's
// joins, whatever generation they name, are admitted as usual. It is sent after Place returns, while
// the caller's transaction may still roll back; a hold for an Episode that never commits expires on
// its own, and until then it only makes the node look fuller than it is. A refusal changes nothing:
// placement already chose the node, and the first join meets the node's own admission.
func (f *Fleet) holdPlacement(node *Adapter, request mediaplane.PlacementRequest, participants int, ttl time.Duration, entry *charge) {
	ctx, cancel := context.WithTimeout(context.Background(), placementHoldTimeout)
	defer cancel()
	hold := protocol.ReserveEpisodeRequest{
		OperationID: placementHoldID(request.TenantID, request.EpisodeID, node.node, participants),
		TenantID:    request.TenantID, EpisodeID: request.EpisodeID, Generation: placementHoldGeneration,
		Shape:      protocol.EpisodeShape{Participants: participants, CamerasPerParticipant: recoveryCameras},
		TTLSeconds: int(ttl / time.Second),
	}
	reserve := f.reserveHold
	if reserve == nil {
		reserve = func(ctx context.Context, node *Adapter, request protocol.ReserveEpisodeRequest) error {
			_, err := node.reserve(ctx, request)
			return err
		}
	}
	if err := reserve(ctx, node, hold); err != nil {
		if f.log != nil {
			f.log.InfoContext(ctx, "chalk sfu node did not hold a placed episode", "event", "chalk_sfu.placement_hold_refused",
				"node", node.node, "expected", participants, "error", err.Error())
		}
		// The node holds only what its joins reserve, so stop charging it the whole class.
		f.mu.Lock()
		entry.packets = entry.firstJoin
		f.mu.Unlock()
		return
	}
	f.mu.Lock()
	entry.heldAt = time.Now()
	f.mu.Unlock()
}

// placementHoldID names one placement hold. The tuple is hashed so a long Episode ID stays within
// the 128 characters the SFU accepts.
func placementHoldID(tenantID, episodeID, node string, participants int) string {
	digest := sha256.Sum256(fmt.Appendf(nil, "%s\x00%s\x00%s\x00%d", tenantID, episodeID, node, participants))
	return "place-" + hex.EncodeToString(digest[:16])
}
