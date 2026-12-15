package chalksfu

import (
	"net/netip"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
)

// A standing node the window controller keeps places like a static one, by its region, and ahead of any demand
// window node.
func TestAControllerStandingNodePlacesByItsRegionLikeAStaticOne(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "sfu-a", region: "sgp1", budget: 36000},
		testNode{id: "window-demand", budget: 36000, window: true},
		testNode{id: "window-fra1", region: "fra1", budget: 36000, window: true, standing: true})
	if got := placeFrom(t, fleet, "SA", 4); got.Node != "window-fra1" || got.Region != "fra1" {
		t.Fatalf("an Episode from SA got %+v, want the standing node in fra1", got)
	}
	if got := placeFrom(t, fleet, "PK", 4).Node; got != "sfu-a" {
		t.Fatalf("an Episode from PK went to %s, want sfu-a in sgp1", got)
	}
	full, _ := placementFleet(t, testNode{id: "sfu-a", region: "sgp1", budget: 36000, reserved: 35000},
		testNode{id: "window-demand", budget: 36000, window: true},
		testNode{id: "window-fra1", region: "fra1", budget: 36000, window: true, standing: true})
	if got := placeFrom(t, full, "PK", 4).Node; got != "window-fra1" {
		t.Fatalf("with sgp1 full an Episode from PK went to %s, want the standing node in fra1 before a demand node", got)
	}
}

// A fleet with no static node places a caller of unknown country in its home region.
func TestAFleetOfControllerStandingNodesPlacesUnknownCallersInItsHomeRegion(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "window-fra1", region: "fra1", budget: 36000, window: true, standing: true},
		testNode{id: "window-sgp1", region: "sgp1", budget: 36000, window: true, standing: true})
	fleet.config.HomeRegion = "sgp1"
	for _, country := range []string{"", "XX"} {
		if got := placeFrom(t, fleet, country, 4).Node; got != "window-sgp1" {
			t.Errorf("an Episode from %q went to %s, want the home region's window-sgp1", country, got)
		}
	}
}

// During a blue/green replacement the journal stops routing new Episodes to the draining node, while the node stays
// reachable for the Episodes already bound to it, and its replacement takes the new ones.
func TestADrainingStandingNodeKeepsItsEpisodesWhileItsReplacementTakesNewOnes(t *testing.T) {
	fleet, _ := placementFleet(t)
	old := sfufleet.Route{ID: "window-sfu-0c1f6d2e-3b4a-4c5d-8e9f-a0b1c2d3e4f5", Address: netip.MustParseAddr("192.0.2.10"), Accepting: true, Region: "fra1", Standing: true}
	replacement := sfufleet.Route{ID: "window-sfu-1c1f6d2e-3b4a-4c5d-8e9f-a0b1c2d3e4f5", Address: netip.MustParseAddr("192.0.2.11"), Accepting: true, Region: "fra1", Standing: true}
	if err := fleet.replaceWindows([]sfufleet.Route{old}); err != nil {
		t.Fatal(err)
	}
	old.Accepting = false
	if err := fleet.replaceWindows([]sfufleet.Route{old, replacement}); err != nil {
		t.Fatal(err)
	}
	fleet.probe(testNode{id: old.ID, budget: 36000}, time.Now())
	fleet.probe(testNode{id: replacement.ID, budget: 36000}, time.Now())
	if got := placeFrom(t, fleet, "SA", 4); got.Node != replacement.ID {
		t.Fatalf("a new Episode went to %s, want the replacement", got.Node)
	}
	if _, err := fleet.Node(old.ID); err != nil {
		t.Fatalf("the draining node is no longer reachable for its live Episodes: %v", err)
	}
	moved := old
	moved.Region = "sgp1"
	if err := fleet.replaceWindows([]sfufleet.Route{moved, replacement}); err == nil {
		t.Fatal("accepted a window node whose region changed")
	}
}
