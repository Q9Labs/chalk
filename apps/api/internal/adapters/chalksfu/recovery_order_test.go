package chalksfu

import (
	"slices"
	"testing"
)

// A node takes a recovered class past its budget, so a recovery asks the nodes with room within their
// budget first. It asks the full ones after them, and never a draining one.
func TestARecoveryAsksTheNodesWithRoomFirst(t *testing.T) {
	const budget = 36000
	empty, full := testNode{budget: budget}, testNode{budget: budget, reserved: 35000}
	for _, tc := range []struct {
		name string
		a, b testNode
		want []string
	}{
		{"both empty", empty, empty, []string{"sfu-a", "sfu-b"}},
		{"the first full", full, empty, []string{"sfu-b", "sfu-a"}},
		{"both full", full, full, []string{"sfu-a", "sfu-b"}},
		{"the empty one draining", full, testNode{budget: budget, draining: true}, []string{"sfu-a"}},
	} {
		tc.a.id, tc.b.id = "sfu-a", "sfu-b"
		fleet, _ := placementFleet(t, tc.a, tc.b)
		var got []string
		for _, node := range fleet.recoveryCandidates(6) {
			got = append(got, node.node)
		}
		if !slices.Equal(got, tc.want) {
			t.Errorf("%s: a class of 6 recovers on %v, want %v", tc.name, got, tc.want)
		}
	}
}

// After a restart many classes recover between two probes. Each counts at its whole size at once, so
// the next one goes to the node that still has room.
func TestARecoveredClassCountsAtItsWholeSizeBeforeTheNextProbe(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000}, testNode{id: "sfu-b", budget: 36000})
	size := 13 // two of these overfill a node, and one with a first join does not
	fleet.ChargeRecovered("sfu-a", size)
	if first := fleet.recoveryCandidates(size)[0].node; first != "sfu-b" {
		t.Errorf("the second class of %d recovers on %s, want sfu-b", size, first)
	}
}
