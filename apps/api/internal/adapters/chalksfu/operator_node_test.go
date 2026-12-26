package chalksfu

import (
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

// An operator checks Frankfurt while Singapore is empty and nearer, without draining Singapore.
func TestAnOperatorsCallRunsOnTheNodeItNames(t *testing.T) {
	for _, expected := range []int{0, 6} {
		for _, node := range []string{"sfu-a", "sfu-b"} {
			for _, country := range []string{"", "SA", "PK"} {
				placement, room := splitPool(t, testNode{reserved: 9000}).Place(mediaplane.PlacementRequest{Node: node, Country: country, Expected: expected})
				if !room || placement.Node != node {
					t.Errorf("an Episode of %d from %q for %s got %+v, room %v", expected, country, node, placement, room)
				}
			}
		}
	}
}

// A named node that cannot take the call refuses it, although Singapore has room for it.
func TestAnOperatorsCallNeverFallsBackToAnotherNode(t *testing.T) {
	for name, fra1 := range map[string]testNode{"full": {reserved: 35000}, "draining": {draining: true}, "guarded": {guarded: true}} {
		if placement, room := splitPool(t, fra1).Place(mediaplane.PlacementRequest{Node: "sfu-b"}); room {
			t.Errorf("Frankfurt %s: the call for sfu-b started on %q", name, placement.Node)
		}
	}
	if placement, room := splitPool(t, testNode{}).Place(mediaplane.PlacementRequest{Node: "sfu-c"}); room {
		t.Errorf("the call for a node the fleet does not have started on %q", placement.Node)
	}
}
