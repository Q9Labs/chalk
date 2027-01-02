package chalksfu

import (
	"errors"
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

// The production pool with a Frankfurt window node a multi-region controller opened, so it names fra1.
func regionalWindowPool(t *testing.T, fra1, sgp1 testNode) *Fleet {
	t.Helper()
	sgp1.id, sgp1.region, sgp1.budget = "sfu-a", "sgp1", 36000
	fra1.id, fra1.region, fra1.budget = "sfu-b", "fra1", 36000
	fleet, _ := placementFleet(t, sgp1, fra1, testNode{id: "window-fra1", region: "fra1", budget: 36000, window: true})
	return fleet
}

// A call from Saudi Arabia or the UK fills the Frankfurt standing node first, then the Frankfurt window node, and only
// then spills to Singapore, booked or not.
func TestARegionalWindowNodeTakesItsRegionsCallsBeforeAFartherRegion(t *testing.T) {
	for _, country := range []string{"SA", "GB"} {
		for _, expected := range []int{0, 6} {
			if got := placeFrom(t, regionalWindowPool(t, testNode{}, testNode{}), country, expected); got.Node != "sfu-b" {
				t.Errorf("%s class of %d with room on sfu-b went to %s, want the standing fra1 node", country, expected, got.Node)
			}
			full := regionalWindowPool(t, testNode{reserved: 35000}, testNode{})
			if got := placeFrom(t, full, country, expected); got.Node != "window-fra1" || got.Region != "fra1" {
				t.Errorf("%s class of %d with sfu-b full went to %s in %q, want the fra1 window node", country, expected, got.Node, got.Region)
			}
		}
	}
}

// A Pakistani call keeps to Singapore's standing node over the Frankfurt window node.
func TestARegionalWindowNodeDoesNotDrawCallsFromANearerStandingNode(t *testing.T) {
	for _, expected := range []int{0, 6} {
		if got := placeFrom(t, regionalWindowPool(t, testNode{reserved: 35000}, testNode{reserved: 20000}), "PK", expected); got.Node != "sfu-a" {
			t.Errorf("PK class of %d went to %s, want sfu-a in Singapore", expected, got.Node)
		}
	}
}

// A window node with no region, as a one-region controller opens, still comes after every standing node.
func TestAWindowNodeWithNoRegionStaysLastResort(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "sfu-a", region: "sgp1", budget: 36000},
		testNode{id: "sfu-b", region: "fra1", budget: 36000, reserved: 20000}, testNode{id: "window-a", budget: 36000, window: true})
	for _, expected := range []int{0, 6} {
		if got := placeFrom(t, fleet, "SA", expected); got.Node == "window-a" {
			t.Errorf("SA class of %d went to the regionless window node while standing nodes had room", expected)
		}
	}
}

// A call refused for room names the region nearest its caller, for the window controller to open room in.
func TestARefusedCallNamesTheRegionNearestItsCaller(t *testing.T) {
	want := map[string]string{"SA": "fra1", "GB": "fra1", "PK": "sgp1", "": "sgp1"}
	for country, region := range want {
		fleet, _ := placementFleet(t, testNode{id: "sfu-a", region: "sgp1", budget: 36000, reserved: 36000},
			testNode{id: "sfu-b", region: "fra1", budget: 36000, reserved: 36000})
		placement, room := fleet.Place(mediaplane.PlacementRequest{Country: country, Expected: 4})
		if room {
			t.Fatalf("a full fleet placed %+v", placement)
		}
		err := placement.Refusal()
		if !errors.Is(err, mediaplane.ErrPlacementRefused) || mediaplane.RefusedRegion(err) != region {
			t.Errorf("refusal from %q: %v in %q, want a refusal naming %q", country, err, mediaplane.RefusedRegion(err), region)
		}
	}
	regionless, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000, reserved: 36000})
	if placement, _ := regionless.Place(mediaplane.PlacementRequest{Country: "SA"}); mediaplane.RefusedRegion(placement.Refusal()) != "" {
		t.Errorf("a fleet with no regions named region %q", placement.Region)
	}
}

// With Frankfurt's standing node full, a Saudi call's best window node is compared with the best standing node
// directly, so a Singapore window node never takes it from Singapore's standing node, in either creation order.
func TestAWindowNodeNeverWinsThroughAnotherWindowNode(t *testing.T) {
	for _, order := range [][2]string{{"window-fra1", "window-sgp1"}, {"window-sgp1", "window-fra1"}} {
		nodes := []testNode{
			{id: "sfu-a", region: "sgp1", budget: 36000},
			{id: "sfu-b", region: "fra1", budget: 36000, reserved: 36000},
		}
		for _, id := range order {
			node := testNode{id: id, region: "sgp1", budget: 36000, window: true}
			if id == "window-fra1" {
				node.region, node.reserved = "fra1", 26000
			}
			nodes = append(nodes, node)
		}
		fleet, _ := placementFleet(t, nodes...)
		if got := placeFrom(t, fleet, "SA", 0); got.Node == "window-sgp1" {
			t.Errorf("windows created %v: an unbooked SA class went to the sgp1 window over the sgp1 standing node", order)
		}
	}
}

// A standing node the window controller keeps fills before its region's demand window node while it has room to spare, even
// with less room than the window node.
func TestAKeptStandingNodeFillsBeforeItsRegionsWindowNode(t *testing.T) {
	for _, reserved := range []int{3000, 36000} {
		fleet, _ := placementFleet(t, testNode{id: "sfu-a", region: "sgp1", budget: 36000},
			testNode{id: "window-fra1", region: "fra1", budget: 36000, window: true},
			testNode{id: "window-kept", region: "fra1", budget: 36000, reserved: reserved, window: true, standing: true})
		want := "window-kept"
		if reserved == 36000 {
			want = "window-fra1"
		}
		if got := placeFrom(t, fleet, "SA", 0); got.Node != want {
			t.Errorf("with %d reserved on the kept standing node an SA class went to %s, want %s", reserved, got.Node, want)
		}
	}
}
