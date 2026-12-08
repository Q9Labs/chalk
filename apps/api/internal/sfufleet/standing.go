package sfufleet

import "context"

// StandingObserver reports how many always-on nodes cannot take a new class right now, because they are draining
// (a deploy or operator drain can last up to an hour) or do not answer. Without it the window planner counts their
// slots as free, opens no window node, and new classes are refused placement until the drain ends.
type StandingObserver interface {
	StandingAvailability(ctx context.Context) (unavailable, total int)
}

// availableStanding removes the share of standing slots that unavailable nodes hold. StandingSlots is one measured
// figure for the whole standing fleet, so each node is taken to hold an even share, rounded up so the planner
// errs toward opening capacity.
func availableStanding(capacity Capacity, unavailable, total int) Capacity {
	if total <= 0 || unavailable <= 0 {
		return capacity
	}
	unavailable = min(unavailable, total)
	capacity.StandingSlots -= (capacity.StandingSlots*unavailable + total - 1) / total
	return capacity
}
