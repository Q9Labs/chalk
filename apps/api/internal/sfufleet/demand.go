// Package sfufleet plans and reconciles scheduled Chalk SFU capacity.
package sfufleet

import (
	"cmp"
	"slices"
	"time"
)

type Booking struct {
	StartsAt     time.Time
	EndsAt       time.Time
	Participants int
	CoveredSlots int
}

type Demand struct {
	Bookings  []Booking
	LiveSlots int
	// LiveSlotsByNode splits LiveSlots by the node boot each class is bound to.
	LiveSlotsByNode map[NodeBoot]int
	// RecentStarts counts live Episodes that started within the last minute.
	RecentStarts int
}

type Capacity struct {
	StandingSlots int
	SlotsPerNode  int
	SpareSlots    int
	MaxNodes      int
	// StandingShort is set while standing nodes are out, so the plan keeps spare headroom.
	StandingShort bool
	// StandingPacketBudget and StandingReservedPackets sum the packets/s budget, and the part live Episodes reserve, of
	// the standing nodes that admit new Episodes. Both are zero when the standing nodes are not watched.
	StandingPacketBudget    int
	StandingReservedPackets int
	// WindowOpen is set while a window node serves or boots, so pressure holds it open down to the release threshold.
	WindowOpen bool
}

type Plan struct {
	PeakBookedSlots int
	RequiredNodes   int
	TargetNodes     int
	// Trigger names why the plan wants window capacity, or is empty when it wants none.
	Trigger string
}

// PlanWindow targets peak concurrent demand. A pair of adjacent bookings can
// use the same capacity. Live load is held through the full lookahead because
// the expected end of a booking is not a deadline on the running Episode.
func PlanWindow(demand Demand, capacity Capacity, now time.Time, lookahead time.Duration) Plan {
	type edge struct {
		at    time.Time
		delta int
	}
	end := now.Add(lookahead)
	edges := make([]edge, 0, len(demand.Bookings)*2)
	for _, booking := range demand.Bookings {
		if !booking.EndsAt.After(now) || !booking.StartsAt.Before(end) {
			continue
		}
		slots := max(0, ClassSlots(booking.Participants, capacity.SlotsPerNode)-booking.CoveredSlots)
		edges = append(edges, edge{booking.StartsAt, slots}, edge{booking.EndsAt, -slots})
	}
	slices.SortFunc(edges, func(a, b edge) int {
		if byTime := a.at.Compare(b.at); byTime != 0 {
			return byTime
		}
		return cmp.Compare(a.delta, b.delta)
	})
	booked, peak := 0, 0
	for _, edge := range edges {
		booked += edge.delta
		peak = max(peak, booked)
	}
	trigger := overflowTrigger(len(edges) > 0, demand, capacity)
	spare := 0
	if trigger != "" {
		spare = capacity.SpareSlots
	}
	shortfall := max(0, demand.LiveSlots+peak+spare-capacity.StandingSlots)
	required := (shortfall + capacity.SlotsPerNode - 1) / capacity.SlotsPerNode
	// A booking or standing outage the standing fleet absorbs needs no node by itself; pressure may still need one.
	if required == 0 {
		if trigger = pressureTrigger(demand, capacity); trigger != "" {
			required = 1
		}
	}
	return Plan{PeakBookedSlots: peak, RequiredNodes: required, TargetNodes: min(required, capacity.MaxNodes), Trigger: trigger}
}

// ClassSlots sizes against the SFU's class reservation, which includes a
// screen share. Four to six participants can reserve 11,520 packets/s versus
// 7,170 for three. Larger calls may reserve the entire node.
func ClassSlots(participants, slotsPerNode int) int {
	switch {
	case participants <= 3:
		return 1
	case participants <= 6:
		return 2
	default:
		return slotsPerNode
	}
}
