package sfufleet

import (
	"net/netip"
	"testing"
	"time"
)

// Each pass says whether a call that finds no room will get some soon, so the API asks it to wait
// only when a node is booting or the controller may still create one.
func TestWindowReconcilerSaysWhetherRoomIsComing(t *testing.T) {
	address := netip.MustParseAddr("192.0.2.9")
	for _, test := range []struct {
		name    string
		prepare func(*windowFixture)
		want    bool
	}{
		{"room for another node", func(*windowFixture) {}, true},
		{"budget spent", func(f *windowFixture) { f.state.NodeTime = 900 * time.Hour }, false},
		{"budget short of another node's minimum time", func(f *windowFixture) {
			f.state.NodeTime = 900*time.Hour - minimumNodeTime + time.Minute
		}, false},
		{"retiring", func(f *windowFixture) { f.reconciler.policy.Retire = true }, false},
		{"every node serving at the cap", func(f *windowFixture) {
			f.reconciler.policy.Capacity.MaxNodes = 1
			f.bound = true
			f.health = Health{Incarnation: "first-boot", Admission: true, Budget: 36000}
			f.state.Nodes = []Node{{ID: "window-node", ProviderID: 123, Address: address, Phase: Serving, CreatedAt: f.state.ObservedAt}}
		}, false},
		{"a node booting at the cap", func(f *windowFixture) {
			f.reconciler.policy.Capacity.MaxNodes = 1
			f.state.Nodes = []Node{{ID: "window-node", ProviderID: 123, Address: address, Phase: Starting, CreatedAt: f.state.ObservedAt}}
		}, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newWindowFixture(t)
			test.prepare(f)
			if _, err := f.reconciler.Reconcile(t.Context()); err != nil {
				t.Fatal(err)
			}
			if len(f.growth) != 1 || f.growth[0] != test.want {
				t.Fatalf("the pass recorded growth %v, want [%v]", f.growth, test.want)
			}
		})
	}
}
