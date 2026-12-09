package sfufleet

import (
	"net/netip"
	"testing"
	"time"
)

// A standing node in a deploy drain takes no new class. With load the standing fleet held before the drain, the
// planner opens a window node instead of leaving new classes with nowhere to go.
func TestWindowPlanOpensANodeWhileAStandingNodeDrains(t *testing.T) {
	f := newWindowFixture(t)
	f.state.Demand.Pending = unbooked(4)
	result, err := f.reconciler.Reconcile(t.Context())
	if err != nil || result.NewNodes != 0 || result.StandingAdmitting != 2 || f.creates != 0 {
		t.Fatalf("both standing nodes admit: result=%+v creates=%d err=%v", result, f.creates, err)
	}
	draining := twoStanding()
	draining[1].Admitting = false
	f.reconciler.policy.Standing = draining
	result, err = f.reconciler.Reconcile(t.Context())
	if err != nil || result.NewNodes != 1 || result.StandingAdmitting != 1 || f.creates != 1 {
		t.Fatalf("standing-b drains: result=%+v creates=%d err=%v", result, f.creates, err)
	}
}

// A window node the plan stops needing drains only after the plan has held without it for calmHold. A burst inside
// that time restarts the clock, and the drain never leaves the fleet short enough to create a node again.
func TestWindowNodeDrainsOnlyAfterTenCalmMinutes(t *testing.T) {
	f := newWindowFixture(t)
	f.state.Nodes = []Node{{
		ID: "window-node", ProviderID: 123, Address: netip.MustParseAddr("192.0.2.9"), Phase: Serving, CreatedAt: f.state.ObservedAt.Add(-time.Hour),
	}}
	f.health = Health{Incarnation: "first-boot", Admission: true, Budget: 36000}
	pass := func(after time.Duration, want Phase) Result {
		t.Helper()
		f.state.ObservedAt = f.state.ObservedAt.Add(after)
		result, err := f.reconciler.Reconcile(t.Context())
		if err != nil || f.state.Nodes[0].Phase != want || f.creates != 0 {
			t.Fatalf("got %s, creates=%d, result=%+v, err=%v; want %s", f.state.Nodes[0].Phase, f.creates, result, err, want)
		}
		return result
	}
	if result := pass(0, Serving); result.Release != "window-node" {
		t.Fatalf("an idle fleet keeps the window node: %+v", result)
	}
	pass(9*time.Minute, Serving)
	// Six classes fill the standing nodes, so the reserve needs the window node and the clock restarts.
	f.state.Demand.Pending = unbooked(6)
	if result := pass(30*time.Second, Serving); result.Release != "" {
		t.Fatalf("the burst still releases the window node: %+v", result)
	}
	f.state.Demand.Pending = nil
	pass(30*time.Second, Serving)
	pass(9*time.Minute, Serving)
	pass(time.Minute, Draining)
	// With the window node draining the two standing nodes still keep the reserve, so nothing is created.
	if result := pass(ReconcileEvery, Draining); result.NewNodes != 0 {
		t.Fatalf("the drain asks for a node again: %+v", result)
	}
}
