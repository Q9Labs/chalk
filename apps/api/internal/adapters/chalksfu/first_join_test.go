package chalksfu

import (
	"testing"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

// A class a Pakistani booking server placed provisionally in Singapore moves to Frankfurt when its
// first person joins from Saudi Arabia or the UK, and stays when they join from Pakistan, the UAE
// or an unknown country.
func TestAFirstJoinFromAnotherRegionMovesAProvisionalPlacement(t *testing.T) {
	from := mediaplane.Allocation{Node: "sfu-a"}
	for country, want := range map[string]string{"SA": "sfu-b", "GB": "sfu-b", "EG": "sfu-b", "PK": "", "AE": "", "": ""} {
		for _, booked := range []int{0, 6} {
			fleet := splitPool(t, testNode{})
			placement, nearer := fleet.PlaceNearer(mediaplane.PlacementRequest{Country: country, Expected: booked}, from)
			if got := map[bool]string{true: placement.Node}[nearer]; got != want {
				t.Errorf("a first join of %d from %q moved to %q (nearer %t), want %q", booked, country, got, nearer, want)
			}
			if nearer && placement.Region != "fra1" {
				t.Errorf("a first join from %q moved to region %q, want fra1", country, placement.Region)
			}
		}
	}
}

// A stay charges nothing, so it leaves room exactly as it found it; a move charges the new node like
// a placement at create.
func TestAFirstJoinThatStaysChargesNothing(t *testing.T) {
	fleet := splitPool(t, testNode{})
	if _, nearer := fleet.PlaceNearer(mediaplane.PlacementRequest{Country: "PK", Expected: 6}, mediaplane.Allocation{Node: "sfu-a"}); nearer {
		t.Fatal("a first join from Pakistan moved a class placed in Singapore")
	}
	for _, node := range []string{"sfu-a", "sfu-b"} {
		if charged, _ := fleet.charged(node, fleet.loads[node]); charged != 0 {
			t.Errorf("a stay charged %s %d packets, want 0", node, charged)
		}
	}
	if _, nearer := fleet.PlaceNearer(mediaplane.PlacementRequest{Country: "SA", Expected: 6}, mediaplane.Allocation{Node: "sfu-a"}); !nearer {
		t.Fatal("a first join from Saudi Arabia stayed in Singapore")
	}
	if charged, _ := fleet.charged("sfu-b", fleet.loads["sfu-b"]); charged == 0 {
		t.Error("a move charged Frankfurt nothing")
	}
}

// A class stays where it was placed when the nearer region has room only for a first join, when the
// nearest node with room is in the same region, and in a fleet without regions.
func TestAFirstJoinStaysWhenMovingGainsNothing(t *testing.T) {
	full, _ := placementFleet(t, testNode{id: "sfu-a", region: "sgp1", budget: 36000},
		testNode{id: "sfu-b", region: "fra1", budget: 36000, reserved: 30000})
	if placement, nearer := full.PlaceNearer(mediaplane.PlacementRequest{Country: "SA", Expected: 6}, mediaplane.Allocation{Node: "sfu-a"}); nearer {
		t.Errorf("a class of 6 moved to a Frankfurt node with room only for its first join: %+v", placement)
	}
	sameRegion, _ := placementFleet(t, testNode{id: "sfu-a", region: "fra1", budget: 36000},
		testNode{id: "sfu-b", region: "fra1", budget: 36000})
	if placement, nearer := sameRegion.PlaceNearer(mediaplane.PlacementRequest{Country: "SA"}, mediaplane.Allocation{Node: "sfu-b"}); nearer {
		t.Errorf("a class moved within Frankfurt: %+v", placement)
	}
	noRegions, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000}, testNode{id: "sfu-b", budget: 36000})
	if placement, nearer := noRegions.PlaceNearer(mediaplane.PlacementRequest{Country: "SA"}, mediaplane.Allocation{Node: "sfu-a", Incarnation: ""}); nearer {
		t.Errorf("a class moved in a fleet without regions: %+v", placement)
	}
	if region := sameRegion.Region("sfu-a"); region != "fra1" {
		t.Errorf("Region(sfu-a) = %q, want fra1", region)
	}
	if region := sameRegion.Region("sfu-z"); region != "" {
		t.Errorf("Region of an unknown node = %q, want empty", region)
	}
}

// A booked class's own hold makes its provisional node look full to selection, so selection picks a
// farther region; the class stays, because no node nearer the person than its own has room.
func TestAFirstJoinNeverMovesAClassFartherAway(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "sfu-a", region: "sgp1", budget: 36000, reserved: 33000},
		testNode{id: "sfu-b", region: "fra1", budget: 36000})
	for _, country := range []string{"PK", "AE", "IN"} {
		if placement, nearer := fleet.PlaceNearer(mediaplane.PlacementRequest{Country: country, Expected: 6}, mediaplane.Allocation{Node: "sfu-a"}); nearer {
			t.Errorf("a class held in Singapore moved to %s for a first join from %s", placement.Node, country)
		}
	}
	if _, nearer := fleet.PlaceNearer(mediaplane.PlacementRequest{Country: "SA", Expected: 6}, mediaplane.Allocation{Node: "sfu-gone"}); nearer {
		t.Error("a class on a node the fleet no longer lists moved")
	}
}
