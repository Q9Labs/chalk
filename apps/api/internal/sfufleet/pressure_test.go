package sfufleet

import (
	"testing"
	"time"
)

// Production-like standing fleet: 20 measured slots, so 70% is 14 slots and 55% is 11.
func TestPlanOpensAWindowNodeUnderPressure(t *testing.T) {
	now := time.Unix(0, 0)
	base := Capacity{StandingSlots: 20, SlotsPerNode: 4, SpareSlots: 4, MaxNodes: 5}
	soon := Booking{StartsAt: now.Add(5 * time.Minute), EndsAt: now.Add(time.Hour), Participants: 2}
	for _, tc := range []struct {
		name     string
		demand   Demand
		capacity func(Capacity) Capacity
		trigger  string
		nodes    int
	}{
		{name: "quiet", demand: Demand{LiveSlots: 13}, trigger: "", nodes: 0},
		{name: "slot threshold", demand: Demand{LiveSlots: 14}, trigger: TriggerSlotThreshold, nodes: 1},
		{name: "held open", demand: Demand{LiveSlots: 11}, capacity: withWindowOpen, trigger: TriggerSlotThreshold, nodes: 1},
		{name: "released", demand: Demand{LiveSlots: 10}, capacity: withWindowOpen, trigger: "", nodes: 0},
		{name: "packet pressure", demand: Demand{LiveSlots: 4}, capacity: withPackets(25200, 36000), trigger: TriggerPacketPressure, nodes: 1},
		{name: "packets below threshold", demand: Demand{LiveSlots: 4}, capacity: withPackets(25100, 36000), trigger: "", nodes: 0},
		{name: "burst", demand: Demand{LiveSlots: 10, RecentStarts: 3}, trigger: TriggerBurstVelocity, nodes: 1},
		{name: "burst on a quiet fleet", demand: Demand{LiveSlots: 9, RecentStarts: 5}, trigger: "", nodes: 0},
		{name: "standing draining", demand: Demand{LiveSlots: 2}, capacity: withStandingOut, trigger: TriggerStandingDraining, nodes: 2},
		{name: "live overflow", demand: Demand{LiveSlots: 21}, trigger: TriggerLiveOverflow, nodes: 2},
		// A small booking that standing absorbs (14 + 1 + 4 spare < 20) does not hide pressure, opening or holding.
		{name: "small booking at threshold", demand: Demand{LiveSlots: 14, Bookings: []Booking{soon}}, trigger: TriggerSlotThreshold, nodes: 1},
		{name: "small booking held open", demand: Demand{LiveSlots: 12, Bookings: []Booking{soon}}, capacity: withWindowOpen, trigger: TriggerSlotThreshold, nodes: 1},
		{name: "small booking alone", demand: Demand{LiveSlots: 2, Bookings: []Booking{soon}}, trigger: "", nodes: 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			capacity := base
			if tc.capacity != nil {
				capacity = tc.capacity(capacity)
			}
			plan := PlanWindow(tc.demand, capacity, now, Lookahead)
			if plan.Trigger != tc.trigger || plan.TargetNodes != tc.nodes {
				t.Fatalf("plan=%+v, want trigger %q and %d nodes", plan, tc.trigger, tc.nodes)
			}
		})
	}
}

func withWindowOpen(c Capacity) Capacity { c.WindowOpen = true; return c }

func withStandingOut(c Capacity) Capacity { c.StandingSlots, c.StandingShort = 0, true; return c }

func withPackets(reserved, budget int) func(Capacity) Capacity {
	return func(c Capacity) Capacity {
		c.StandingReservedPackets, c.StandingPacketBudget = reserved, budget
		return c
	}
}

// Load that wanders between the release and open thresholds never opens a node from cold and never drains an open
// one. Only crossing a threshold changes the target.
func TestWindowReconcilerDoesNotFlapAroundTheThreshold(t *testing.T) {
	f := newWindowFixture(t)
	f.reconciler.policy.Capacity.StandingSlots = 20
	f.createID = 123
	target := func(live int) int {
		t.Helper()
		f.state.Demand.LiveSlots = live
		f.state.ObservedAt = f.state.ObservedAt.Add(ReconcileEvery)
		result, err := f.reconciler.Reconcile(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		return result.TargetNodes
	}
	for _, live := range []int{12, 13, 11, 13, 12} {
		if got := target(live); got != 0 {
			t.Fatalf("live=%d below 70%% opened %d nodes from cold", live, got)
		}
	}
	if got := target(14); got != 1 || f.creates != 1 {
		t.Fatalf("live=14 target=%d creates=%d, want one node", got, f.creates)
	}
	for _, live := range []int{13, 11, 12, 11, 13} {
		if got := target(live); got != 1 {
			t.Fatalf("live=%d between 55%% and 70%% dropped the open node: target=%d", live, got)
		}
	}
	if got := target(10); got != 0 {
		t.Fatalf("live=10 below 55%% kept target=%d", got)
	}
	if f.creates != 1 {
		t.Fatalf("creates=%d, want the one node only", f.creates)
	}
}
