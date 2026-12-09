package sfufleet

import "context"

// Why the plan wants window capacity. The first three keep a node's worth of spare slots on top of the load; the
// pressure triggers open one window node before standing capacity runs out.
const (
	TriggerBooked           = "booked"
	TriggerStandingDraining = "standing_draining"
	TriggerLiveOverflow     = "live_overflow"
	TriggerSlotThreshold    = "slot_threshold"
	TriggerPacketPressure   = "pps_pressure"
	TriggerBurstVelocity    = "burst_velocity"
)

// A window node opens when standing load reaches openPercent and, once open, holds until load falls below
// holdPercent, so load that hovers near the threshold never opens and drains a node pass after pass. Retiring a
// node still waits out minimumUptime.
const (
	openPercent  = 70
	holdPercent  = 55
	burstStarts  = 3
	burstPercent = 50
)

func overflowTrigger(booked bool, demand Demand, capacity Capacity) string {
	switch {
	case booked:
		return TriggerBooked
	case capacity.StandingShort:
		return TriggerStandingDraining
	case demand.LiveSlots > capacity.StandingSlots:
		return TriggerLiveOverflow
	}
	return ""
}

// pressureTrigger opens a window node while the standing nodes still have room, because a new node takes a minute
// or more to serve. It reads three signals: class slots against measured standing capacity; packets/s live Episodes
// reserve against the standing nodes' budget, which catches high-bitrate classes the slot estimate undercounts; and a
// burst of Episodes started within the last minute once standing is half used. A CPU-starved standing node already
// closes its own admission (host.admissionReason), which counts it out of standing capacity as StandingShort.
func pressureTrigger(demand Demand, capacity Capacity) string {
	threshold := openPercent
	if capacity.WindowOpen {
		threshold = holdPercent
	}
	switch {
	case reaches(demand.LiveSlots, capacity.StandingSlots, threshold):
		return TriggerSlotThreshold
	case reaches(capacity.StandingReservedPackets, capacity.StandingPacketBudget, threshold):
		return TriggerPacketPressure
	case demand.RecentStarts >= burstStarts && reaches(demand.LiveSlots, capacity.StandingSlots, burstPercent):
		return TriggerBurstVelocity
	}
	return ""
}

// reaches reports whether used is at least percent of a positive total.
func reaches(used, total, percent int) bool {
	return total > 0 && used*100 >= total*percent
}

func windowOpen(nodes []Node) bool {
	for _, node := range nodes {
		if node.Phase == Serving || node.Phase == Starting {
			return true
		}
	}
	return false
}

// logTrigger says once when the reason the plan wants window capacity changes, with the signals behind it.
func (r *Reconciler) logTrigger(ctx context.Context, plan Plan, demand Demand, capacity Capacity) {
	if plan.Trigger == r.trigger {
		return
	}
	r.log.InfoContext(ctx, "SFU window trigger changed", "event", "sfu_window.trigger", "trigger", plan.Trigger,
		"previous", r.trigger, "required_nodes", plan.RequiredNodes, "live_slots", demand.LiveSlots,
		"standing_slots", capacity.StandingSlots, "reserved_packets", capacity.StandingReservedPackets,
		"packet_budget", capacity.StandingPacketBudget, "recent_starts", demand.RecentStarts, "window_open", capacity.WindowOpen)
	r.trigger = plan.Trigger
}
