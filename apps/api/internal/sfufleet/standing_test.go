package sfufleet

import (
	"context"
	"testing"
)

type standingStub struct{ unavailable, total int }

func (s standingStub) StandingAvailability(context.Context) (int, int) { return s.unavailable, s.total }

// A standing node in a deploy drain takes no new class. With live load that the standing fleet covered before the
// drain, the planner must now open a window node instead of leaving new classes with nowhere to go.
func TestWindowPlanOpensCapacityWhileAStandingNodeDrains(t *testing.T) {
	f := newWindowFixture(t)
	f.state.Demand.LiveSlots = 3

	result, err := f.reconciler.Reconcile(t.Context())
	if err != nil || result.TargetNodes != 0 || result.StandingSlots != 8 {
		t.Fatalf("all standing nodes healthy: result=%+v err=%v", result, err)
	}

	f.reconciler.policy.Standing = standingStub{unavailable: 1, total: 1}
	result, err = f.reconciler.Reconcile(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if result.StandingSlots != 0 || result.StandingUnavailable != 1 || result.TargetNodes < 1 || f.creates != 1 {
		t.Fatalf("the only standing node is draining: result=%+v creates=%d", result, f.creates)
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
