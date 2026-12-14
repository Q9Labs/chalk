package sfufleet

import (
	"net/netip"
	"testing"
)

// A window node's capture worker identity lasts a week and nothing renews it, so a node that keeps serving demand
// drains at MaxWindowNodeAge and stays drained even while the plan needs capacity; a new node takes its place.
func TestWindowReconcilerDrainsANodeAtItsMaximumAgeAndNeverReopensIt(t *testing.T) {
	f := newWindowFixture(t)
	f.state.Demand.Pending = unbooked(9)
	f.state.Nodes = []Node{{ID: "window-node", ProviderID: 123, Address: netip.MustParseAddr("192.0.2.9"), Phase: Serving, CreatedAt: f.state.ObservedAt.Add(-MaxWindowNodeAge)}}
	f.bound = true
	f.health = Health{Incarnation: "first-boot", Admission: true, Budget: 36000}
	f.reconciler.policy.Capacity.MaxNodes = 1
	f.reconcile(t, Draining, Draining)
	if f.health.Draining {
		t.Fatal("an aged node drained its live Episodes instead of closing to new ones")
	}
}

func TestWindowReconcilerKeepsAYoungerNodeServing(t *testing.T) {
	f := newWindowFixture(t)
	f.state.Demand.Pending = unbooked(9)
	f.state.Nodes = []Node{{ID: "window-node", ProviderID: 123, Address: netip.MustParseAddr("192.0.2.9"), Phase: Serving, CreatedAt: f.state.ObservedAt.Add(-MaxWindowNodeAge + 2*ReconcileEvery)}}
	f.bound = true
	f.health = Health{Incarnation: "first-boot", Admission: true, Budget: 36000}
	f.reconciler.policy.Capacity.MaxNodes = 1
	f.reconcile(t, Serving)
}
