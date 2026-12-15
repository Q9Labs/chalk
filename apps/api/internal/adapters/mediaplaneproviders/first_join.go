package mediaplaneproviders

import (
	"context"
	"log/slog"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// placeFirstJoin settles the provisional placement of an Episode its Tenant's server created (see
// mediaplane.PlacedAtFirstJoin) at the first call that resolves its media, before any SFU session
// exists. The server, a booking cron say, calls from wherever it is hosted, so the Episode starts on
// the fleet's home region.
//
// A session lives on one node, and a move strands it: a receive-only client does not replace a
// session its node no longer knows. So the first resolve always claims the placement, and only a
// resolve from a person's own device (a public invite arrival, mediaplane.CallerOnDevice) may move
// it, because that resolve comes before the session it creates. A Tenant's server's admission or
// access grant creates the session on the provisional node, so its resolve claims the placement
// where it is, and nothing moves the class after that. It returns the binding the call should use:
//
//   - The binding as given when the binding moved already (a recovery or an earlier first join,
//     generation above 0), or the Episode was placed by a device at create.
//   - The binding moved to the person's region, generation 1, when a device's resolve claims the
//     placement and the fleet has a node with room for the class in a region nearer that person.
//     The provisional node owes a retire, as after a recovery, so it never serves the Episode.
//   - The stored binding, unchanged, when the claim keeps the class where it is.
//   - The stored binding when another call claimed it first, or moved it after this call read the
//     Episode: concurrent first calls serialize on the claim, so every join follows one placement.
//
// A resolve that only checks SDK compatibility (mediaplane.ForCompatibilityCheck), such as a
// waiting-room request's, creates no session and leaves the placement unsettled.
//
// A failure to read or settle keeps the provisional binding: the class still runs, where it would
// have run before first-join placement existed.
func (r Registry) placeFirstJoin(ctx context.Context, tenantID, episodeID utilities.ID, binding mediaplane.Binding) mediaplane.Binding {
	if r.chalk == nil || r.recovery == nil {
		return binding
	}
	placed, moved := firstJoin{fleet: r.chalk, recovery: r.recovery}.settle(ctx, tenantID, episodeID, binding)
	if moved {
		r.retireLeft(ctx, retirementDebts(tenantID, episodeID, placed))
	}
	return placed
}

// firstJoinFleet is what first-join placement asks of the Chalk SFU fleet.
type firstJoinFleet interface {
	PlaceNearer(request mediaplane.PlacementRequest, from mediaplane.Allocation) (mediaplane.Placement, bool)
	Region(node string) string
}

type firstJoin struct {
	fleet    firstJoinFleet
	recovery EpisodeRecovery
}

// settle is placeFirstJoin without the retire: moved reports that this join moved the binding, so
// the provisional allocation is owed one.
func (f firstJoin) settle(ctx context.Context, tenantID, episodeID utilities.ID, binding mediaplane.Binding) (mediaplane.Binding, bool) {
	if mediaplane.CompatibilityCheckOnly(ctx) || !binding.Is(mediaplane.ProviderChalkSFU) || binding.Node == "" || binding.Generation != 0 {
		return binding, false
	}
	booked, pending, generation, err := f.recovery.FirstJoinPlacement(ctx, tenantID, episodeID)
	if err != nil {
		slog.WarnContext(ctx, "chalk sfu first join placement not read", "event", "chalk_sfu.first_join_unread", "episode_id", episodeID.String(), "error", err.Error())
		return binding, false
	}
	if generation != binding.Generation {
		// Another join placed it, or a recovery moved it, after this call read the Episode.
		return f.storedBinding(ctx, tenantID, episodeID, binding), false
	}
	if !pending {
		return binding, false
	}
	country := mediaplane.CallerCountry(ctx)
	var next *mediaplane.Binding
	if mediaplane.CallerOnDevice(ctx) {
		next = f.nearer(ctx, mediaplane.PlacementRequest{TenantID: tenantID.String(), EpisodeID: episodeID.String(), Expected: booked, Country: country}, binding)
	}
	claimed, moved, next, err := f.claim(ctx, tenantID, episodeID, next)
	if err != nil {
		slog.WarnContext(ctx, "chalk sfu first join placement not settled", "event", "chalk_sfu.first_join_unsettled", "episode_id", episodeID.String(), "error", err.Error())
		return binding, false
	}
	if !claimed {
		return f.storedBinding(ctx, tenantID, episodeID, binding), false
	}
	if !moved {
		if next != nil {
			// A recovery moved it between the read and the claim, or the Episode ended.
			binding = f.storedBinding(ctx, tenantID, episodeID, binding)
		}
		f.logPlaced(ctx, tenantID, episodeID, country, binding, binding.Node, booked)
		return binding, false
	}
	f.logPlaced(ctx, tenantID, episodeID, country, *next, binding.Node, booked)
	return *next, true
}

// nearer is the binding moved to the joining person's region, or nil when the class should stay.
func (f firstJoin) nearer(ctx context.Context, request mediaplane.PlacementRequest, binding mediaplane.Binding) *mediaplane.Binding {
	placement, nearer := f.fleet.PlaceNearer(request, binding.Current())
	if !nearer {
		return nil
	}
	moved, err := binding.Moved(placement)
	if err != nil {
		slog.WarnContext(ctx, "chalk sfu first join placement invalid", "event", "chalk_sfu.first_join_invalid", "episode_id", request.EpisodeID, "error", err.Error())
		return nil
	}
	return &moved
}

// claim settles the placement with next. When the move fails, a window node draining under it say,
// it claims the placement without it, so a later join never moves a class people are already in;
// next is then nil.
func (f firstJoin) claim(ctx context.Context, tenantID, episodeID utilities.ID, next *mediaplane.Binding) (claimed, moved bool, settled *mediaplane.Binding, err error) {
	claimed, moved, err = f.recovery.SettleFirstJoinPlacement(ctx, tenantID, episodeID, next)
	if err == nil || next == nil {
		return claimed, moved, next, err
	}
	slog.WarnContext(ctx, "chalk sfu first join move refused", "event", "chalk_sfu.first_join_move_refused", "episode_id", episodeID.String(), "node", next.Node, "error", err.Error())
	claimed, moved, err = f.recovery.SettleFirstJoinPlacement(ctx, tenantID, episodeID, nil)
	return claimed, moved, nil, err
}

// storedBinding follows the binding another writer stored, or keeps fallback when it cannot read it.
func (f firstJoin) storedBinding(ctx context.Context, tenantID, episodeID utilities.ID, fallback mediaplane.Binding) mediaplane.Binding {
	stored, err := f.recovery.Binding(ctx, tenantID, episodeID)
	if err != nil || stored == nil {
		return fallback
	}
	return *stored
}

// logPlaced records where a server-created Episode was placed at its first join, beside the
// country of the person who joined, as chalk_sfu.placed records a placement at create.
func (f firstJoin) logPlaced(ctx context.Context, tenantID, episodeID utilities.ID, country string, binding mediaplane.Binding, from string, booked int) {
	slog.InfoContext(ctx, "chalk sfu placed an episode at its first join", "event", "chalk_sfu.placed", "placed_at", mediaplane.PlacedAtFirstJoinLabel,
		"episode_id", episodeID.String(), "tenant_id", tenantID.String(), "node", binding.Node, "sfu_region", f.fleet.Region(binding.Node),
		"caller_country", country, "provisional_node", from, "provisional_region", f.fleet.Region(from), "moved", binding.Node != from,
		"expected", mediaplane.PlacementRequest{Expected: booked}.ExpectedSize())
}
