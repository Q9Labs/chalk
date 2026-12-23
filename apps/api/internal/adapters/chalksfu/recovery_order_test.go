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
