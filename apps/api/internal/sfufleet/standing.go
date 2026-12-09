package sfufleet

import "context"

// StandingObservation is one look at the always-on nodes. A node is unavailable when it would refuse a new class: it is
// draining (a deploy or operator drain can last up to an hour), its host guard has closed admission, it answers
// not-ready, or it does not answer. Serving lists the unavailable nodes that answered, with the boot they answered from,
// so they still serve the classes bound to that boot.
type StandingObservation struct {
	Total       int
	Unavailable int
	Serving     []NodeBoot
	// PacketBudget and ReservedPackets sum the packets/s budget, and the part live Episodes reserve, of the nodes
	// that admit new Episodes.
	PacketBudget    int
	ReservedPackets int
}

// NodeBoot names one boot of a standing node. A node that restarts keeps its name but loses its allocations, so a
// class bound to an earlier boot needs room elsewhere even while the node answers again.
type NodeBoot struct {
	Node        string
	Incarnation string
}

// StandingObserver watches the always-on nodes. Without it the window planner counts their slots as free, opens no
// window node, and new classes are refused placement until a drain ends.
type StandingObserver interface {
	StandingAvailability(ctx context.Context) StandingObservation
}

// observeStanding fits the plan's inputs to what the standing fleet can take right now. The slots of unavailable nodes
// leave standing capacity, and with them the classes those nodes still serve leave the live load, since those classes
// do not need room elsewhere. Only classes bound to the boot the node answered from leave: classes on a silent node, or
// bound to an earlier boot of a node that restarted, stay in the load, since nothing proves they are still served.
// While any standing node is out, the planner keeps spare headroom, so a new class finds room even when the remaining
// nodes are exactly full or there are none.
func observeStanding(ctx context.Context, observer StandingObserver, capacity Capacity, demand Demand) (Capacity, Demand, int) {
	if observer == nil {
		return capacity, demand, 0
	}
	observation := observer.StandingAvailability(ctx)
	capacity = availableStanding(capacity, observation.Unavailable, observation.Total)
	capacity.StandingPacketBudget, capacity.StandingReservedPackets = observation.PacketBudget, observation.ReservedPackets
	for _, boot := range observation.Serving {
		demand.LiveSlots -= demand.LiveSlotsByNode[boot]
	}
	demand.LiveSlots = max(0, demand.LiveSlots)
	return capacity, demand, observation.Unavailable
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
	capacity.StandingShort = true
	return capacity
}
