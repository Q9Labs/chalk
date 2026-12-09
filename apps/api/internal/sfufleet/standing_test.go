package sfufleet

import (
	"context"
	"testing"
)

type standingStub StandingObservation

func (s standingStub) StandingAvailability(context.Context) StandingObservation {
	return StandingObservation(s)
}

// A standing node in a deploy drain takes no new class. With live load that the standing fleet covered before the
// drain, the planner must now open a window node instead of leaving new classes with nowhere to go.
func TestWindowPlanOpensCapacityWhileAStandingNodeDrains(t *testing.T) {
	f := newWindowFixture(t)
	f.state.Demand.LiveSlots = 3

	result, err := f.reconciler.Reconcile(t.Context())
	if err != nil || result.TargetNodes != 0 || result.StandingSlots != 8 {
		t.Fatalf("all standing nodes healthy: result=%+v err=%v", result, err)
	}

	f.reconciler.policy.Standing = standingStub{Unavailable: 1, Total: 1}
	result, err = f.reconciler.Reconcile(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if result.StandingSlots != 0 || result.StandingUnavailable != 1 || result.TargetNodes < 1 || f.creates != result.TargetNodes {
		t.Fatalf("the only standing node is draining: result=%+v creates=%d", result, f.creates)
	}
}

// The fixture's standing fleet is two nodes of 4 slots, window nodes hold 4 slots, and the planner keeps 4 spare.
func TestWindowPlanDuringAStandingOutage(t *testing.T) {
	a1, b1 := NodeBoot{Node: "a", Incarnation: "boot-1"}, NodeBoot{Node: "b", Incarnation: "boot-1"}
	for _, test := range []struct {
		name     string
		standing StandingObservation
		live     map[NodeBoot]int
		want     int
	}{
		// Before, 4 live slots against the 4 the healthy node has planned nothing, and new classes had no room.
		{"the remaining node is exactly full", StandingObservation{Total: 2, Unavailable: 1, Serving: []NodeBoot{a1}}, map[NodeBoot]int{b1: 4}, 1},
		{"the only standing node drains with no class", StandingObservation{Total: 1, Unavailable: 1, Serving: []NodeBoot{a1}}, nil, 1},
		// The draining node keeps its 4 slots of classes, so only b's class needs room: 1 + 4 spare - 4 standing.
		// Before, all 5 were charged against b and the planner opened two nodes.
		{"an occupied node drains", StandingObservation{Total: 2, Unavailable: 1, Serving: []NodeBoot{a1}}, map[NodeBoot]int{a1: 4, b1: 1}, 1},
		// Silence does not prove a's classes are still served, so they still need room.
		{"an occupied node goes silent", StandingObservation{Total: 2, Unavailable: 1}, map[NodeBoot]int{a1: 4, b1: 1}, 2},
		// a restarted and came back guarded: its classes from the earlier boot lost their allocations and need room, while
		// a class placed on the new boot is still served there.
		{"a restarted node comes back guarded", StandingObservation{Total: 2, Unavailable: 1, Serving: []NodeBoot{{Node: "a", Incarnation: "boot-2"}}},
			map[NodeBoot]int{a1: 4, {Node: "a", Incarnation: "boot-2"}: 2, b1: 1}, 2},
		// A binding written before incarnations were recorded cannot be matched to a boot, so it stays in the load.
		{"a class bound without a boot", StandingObservation{Total: 2, Unavailable: 1, Serving: []NodeBoot{a1}}, map[NodeBoot]int{{Node: "a"}: 4, b1: 1}, 2},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newWindowFixture(t)
			for _, slots := range test.live {
				f.state.Demand.LiveSlots += slots
			}
			f.state.Demand.LiveSlotsByNode = test.live
			f.reconciler.policy.Standing = standingStub(test.standing)
			result, err := f.reconciler.Reconcile(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			if result.TargetNodes != test.want {
				t.Fatalf("target %d window nodes, want %d: %+v", result.TargetNodes, test.want, result)
			}
		})
	}
}

func TestAvailableStandingTakesAnEvenShareRoundedUp(t *testing.T) {
	for _, test := range []struct{ standing, unavailable, total, want int }{
		{8, 0, 2, 8},
		{8, 1, 2, 4},
		{9, 1, 2, 4},
		{8, 2, 2, 0},
		{8, 5, 2, 0},
		{8, 1, 0, 8},
	} {
		got := availableStanding(Capacity{StandingSlots: test.standing}, test.unavailable, test.total).StandingSlots
		if got != test.want {
			t.Errorf("standing=%d unavailable=%d/%d: got %d slots, want %d", test.standing, test.unavailable, test.total, got, test.want)
		}
	}
}
