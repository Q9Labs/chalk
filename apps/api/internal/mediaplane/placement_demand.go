package mediaplane

import "context"

// PlacementDemand is what Episode creation knows about the call it is placing and about the calls
// already placed, read in the creating transaction. A booked class grows after its first join, so
// placement reserves room for its whole roster instead of the two Participants a first join takes.
type PlacementDemand struct {
	// EpisodeID is the Episode being placed.
	EpisodeID string
	// Expected is the booked roster of the class starting now in this Space, or zero without a booking.
	Expected int
	// Promises are the booked calls placed recently whose roster has not all joined yet. Their nodes
	// keep room for the rest, so a later class does not take the seats of an earlier one's latecomers.
	Promises []PlacementPromise
	// StartingWindowNodes counts window nodes created recently that are still booting. A class that
	// fits nowhere waits for one instead of crowding a node it would outgrow.
	StartingWindowNodes int
}

// PlacementPromise is one placed Episode's booked roster and the Participants it has now.
type PlacementPromise struct {
	EpisodeID string
	Node      string
	Expected  int
	Live      int
}

type placementDemandKey struct{}

// WithPlacementDemand carries the demand to the media plane resolver.
func WithPlacementDemand(ctx context.Context, demand PlacementDemand) context.Context {
	return context.WithValue(ctx, placementDemandKey{}, demand)
}

// PlacementDemandFrom is the demand WithPlacementDemand carried, or none.
func PlacementDemandFrom(ctx context.Context) PlacementDemand {
	demand, _ := ctx.Value(placementDemandKey{}).(PlacementDemand)
	return demand
}
