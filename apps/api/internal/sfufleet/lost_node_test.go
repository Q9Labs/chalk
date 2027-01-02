package sfufleet

import (
	"errors"
	"net/netip"
	"testing"
	"time"
)

// A window node whose SFU stops answering while its Droplet stays active keeps its classes counted as served for
// lostAfter, so one missed probe moves nothing; after that its classes are packed again, so recovery finds room.
func TestAWindowNodeThatStopsAnsweringLosesItsClassesToThePlan(t *testing.T) {
	f := newWindowFixture(t)
	f.state.Nodes = []Node{{ID: "window-node", ProviderID: 123, Address: netip.MustParseAddr("192.0.2.9"), Phase: Serving, CreatedAt: f.state.ObservedAt.Add(-time.Hour)}}
	f.droplet = Droplet{ID: 123, Address: netip.MustParseAddr("192.0.2.9"), Active: true}
	f.bound = true
	standing := twoStanding()
	standing[0].Reserved, standing[1].Reserved = 1000, 1000
	f.reconciler.policy.Standing = standing
	f.state.Demand.Live = []LiveClass{{Boot: NodeBoot{Node: "window-node", Incarnation: "first-boot"}, Participants: 12, Expected: 12}}
	f.health = Health{Incarnation: "first-boot", Admission: true, Budget: 36000, Reserved: 36000}
	pass := func(after time.Duration) Result {
		t.Helper()
		f.state.ObservedAt = f.state.ObservedAt.Add(after)
		result, err := f.reconciler.Reconcile(t.Context())
		if !errors.Is(err, f.healthErr) {
			t.Fatalf("got %v, want %v", err, f.healthErr)
		}
		return result
	}
	if result := pass(0); result.Packed != 0 {
		t.Fatalf("an answering node's class was packed again: %+v", result)
	}
	f.healthErr = errors.New("SFU control did not answer")
	if result := pass(ReconcileEvery); result.Packed != 0 || result.NewNodes != 0 {
		t.Fatalf("one missed probe moved the class: %+v", result)
	}
	// The class of twelve (36,000) fits neither standing node (35,000 free each), so once the node counts as lost a window node opens for it.
	if result := pass(lostAfter); result.Packed != 1 || result.NewNodes != 1 || f.creates != 1 {
		t.Fatalf("a node silent for %v kept its class: %+v, creates %d", lostAfter, result, f.creates)
	}
}

// A budget too short for another node's minimum time stops creates but drains nothing the plan still needs; only a
// spent budget retires the fleet.
func TestABudgetTooShortForAnotherNodeDrainsNothing(t *testing.T) {
	f := newWindowFixture(t)
	f.state.Nodes = []Node{{ID: "window-node", ProviderID: 123, Address: netip.MustParseAddr("192.0.2.9"), Phase: Serving, CreatedAt: f.state.ObservedAt.Add(-time.Hour)}}
	f.droplet = Droplet{ID: 123, Address: netip.MustParseAddr("192.0.2.9"), Active: true}
	f.health = Health{Incarnation: "first-boot", Admission: true, Budget: 36000}
	f.state.Demand.Pending = unbooked(12)
	f.state.NodeTime = 900*time.Hour - time.Minute
	result, err := f.reconciler.Reconcile(t.Context())
	if err != nil || !result.BudgetLimited || f.creates != 0 || f.state.Nodes[0].Phase != Serving {
		t.Fatalf("result=%+v creates=%d node=%s err=%v", result, f.creates, f.state.Nodes[0].Phase, err)
	}
	f.state.NodeTime = 900 * time.Hour
	if _, err := f.reconciler.Reconcile(t.Context()); err != nil || f.state.Nodes[0].Phase != Draining {
		t.Fatalf("a spent budget left node %s, err %v", f.state.Nodes[0].Phase, err)
	}
}

// A booked class larger than any node admits is planned at the largest class a window node holds, so the node opened
// for it holds it on the next pass and nothing more is created.
func TestAClassNoNodeAdmitsDoesNotKeepOpeningNodes(t *testing.T) {
	f := newWindowFixture(t)
	full := twoStanding()
	full[0].Reserved, full[1].Reserved = 36000, 36000
	f.reconciler.policy.Standing = full
	f.state.Demand.Pending = pending(40)
	first, err := f.reconciler.Reconcile(t.Context())
	if err != nil || first.Oversized != 1 || first.NewNodes != 2 || f.creates != 2 {
		t.Fatalf("first pass: result=%+v creates=%d err=%v; want the class's node and one for the reserve", first, f.creates, err)
	}
	for pass := range 3 {
		f.state.ObservedAt = f.state.ObservedAt.Add(StartingEvery)
		result, err := f.reconciler.Reconcile(t.Context())
		if err != nil || result.NewNodes != 0 || f.creates != 2 {
			t.Fatalf("pass %d: result=%+v creates=%d err=%v; want no more nodes", pass+2, result, f.creates, err)
		}
	}
}
