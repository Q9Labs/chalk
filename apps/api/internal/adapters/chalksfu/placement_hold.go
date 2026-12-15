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

// holdPlacement asks the node to hold a new booked Episode at its booked size, so the node's
// reservedPackets, which every API replica and the window controller read, counts the whole class
// from its placement instead of growing one join at a time. The SFU keeps the hold until that many
// Participants joined or MaxReservationTTLSeconds passed, whichever is first.
//
// The hold names no allocation generation, so it raises no retirement floor and the Episode's
// joins, whatever generation they name, are admitted as usual. It is sent after Place returns, while
// the caller's transaction may still roll back; a hold for an Episode that never commits expires on
// its own, and until then it only makes the node look fuller than it is. A refusal changes nothing:
// placement already chose the node, and the first join meets the node's own admission.
func (f *Fleet) holdPlacement(node *Adapter, request mediaplane.PlacementRequest, participants int, entry *charge) {
	ctx, cancel := context.WithTimeout(context.Background(), placementHoldTimeout)
	defer cancel()
	hold := protocol.ReserveEpisodeRequest{
		OperationID: placementHoldID(request.TenantID, request.EpisodeID, node.node, participants),
		TenantID:    request.TenantID, EpisodeID: request.EpisodeID, Generation: placementHoldGeneration,
		Shape:      protocol.EpisodeShape{Participants: participants, CamerasPerParticipant: recoveryCameras},
		TTLSeconds: protocol.MaxReservationTTLSeconds,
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

// commitPlacement names the selected node for the request and charges it what this process placed
// there, with a node hold for a booked class (see Place). It holds f.mu.
func (f *Fleet) commitPlacement(request mediaplane.PlacementRequest, selection placementSelection) (placement mediaplane.Placement) {
	expected := request.ExpectedSize()
	placement = mediaplane.Placement{Node: selection.node.node, Incarnation: selection.load.incarnation, Reason: mediaplane.PlacementPrimary, Expected: expected, Region: selection.node.region}
	placement.Short = selection.short
	entry := &charge{at: time.Now(), packets: selection.load.episode, firstJoin: selection.load.episode}
	f.inflight[placement.Node] = append(f.inflight[placement.Node], entry)
	switch {
	case selection.short:
	case request.Expected == 0:
		entry.growth = selection.load.reservation(expected) - entry.packets
	default:
		entry.packets = selection.load.reservation(expected)
		if request.EpisodeID != "" && selection.load.maxParticipants() > 0 {
			go f.holdPlacement(selection.node, request, expected, entry)
		}
	}
	return placement
}
