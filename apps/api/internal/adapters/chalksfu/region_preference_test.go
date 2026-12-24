package chalksfu

import (
	"strings"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

func placeFrom(t *testing.T, fleet *Fleet, country string, expected int) mediaplane.Placement {
	t.Helper()
	placement, room := fleet.Place(mediaplane.PlacementRequest{Country: country, Expected: expected})
	if !room {
		t.Fatalf("an Episode of %d from %q found no node: %+v", expected, country, placement)
	}
	return placement
}

// The production pool split across Singapore and Frankfurt, both idle.
func splitPool(t *testing.T, fra1 testNode) *Fleet {
	t.Helper()
	fra1.id, fra1.region, fra1.budget = "sfu-b", "fra1", 36000
	fleet, _ := placementFleet(t, testNode{id: "sfu-a", region: "sgp1", budget: 36000}, fra1)
	return fleet
}

// A call from Saudi Arabia, Kuwait, Qatar, Egypt, Europe or America goes to Frankfurt, and one from
// Pakistan, the UAE, Oman, India or South-east Asia to Singapore, booked or not. A caller of unknown country stays on the first
// standing node's region, where every call went before regions.
func TestACallGoesToTheRegionNearestItsCaller(t *testing.T) {
	want := map[string]string{
		"SA": "fra1", "KW": "fra1", "QA": "fra1", "EG": "fra1", "JO": "fra1", "TR": "fra1", "GB": "fra1", "DE": "fra1", "US": "fra1", "NG": "fra1",
		"PK": "sgp1", "AE": "sgp1", "OM": "sgp1", "IN": "sgp1", "BD": "sgp1", "MY": "sgp1", "ID": "sgp1", "AU": "sgp1",
		"": "sgp1", "XX": "sgp1",
	}
	for country, region := range want {
		for _, expected := range []int{0, 6} {
			placement := placeFrom(t, splitPool(t, testNode{}), country, expected)
			if placement.Region != region {
				t.Errorf("an Episode of %d from %q went to %s in %q, want %q", expected, country, placement.Node, placement.Region, region)
			}
		}
	}
}

// When Frankfurt is full, draining, guarded or silent, a call from Saudi Arabia or the UK still
// starts, in Singapore, with room for its whole class.
func TestACallFallsBackToTheNextRegionWhenItsOwnCannotTakeIt(t *testing.T) {
	cases := map[string]testNode{
		"full":                   {reserved: 35000},
		"draining":               {draining: true},
		"guarded":                {guarded: true},
		"too full for the class": {reserved: 30000},
		// Little charged, but forwarding near its measured line.
		"past its measured line": {reserved: 5000, admit: 32400, actual: 31000},
	}
	for name, fra1 := range cases {
		for _, country := range []string{"SA", "GB"} {
			placement := placeFrom(t, splitPool(t, fra1), country, 6)
			if placement.Node != "sfu-a" || placement.Short {
				t.Errorf("Frankfurt %s: an Episode of 6 from %s got %+v, want the whole class on sfu-a in Singapore", name, country, placement)
			}
		}
	}
	silent := splitPool(t, testNode{})
	silent.probe(testNode{id: "sfu-b", region: "fra1", budget: 36000}, time.Now().Add(-time.Minute))
	if placement := placeFrom(t, silent, "SA", 6); placement.Node != "sfu-a" {
		t.Errorf("Frankfurt silent: an Episode from SA went to %s, want sfu-a", placement.Node)
	}
}

// A booking of two gets a silent third, so it is sized for three: a Singapore node with room for two
// but not three no longer takes the class and refuses its last join while Frankfurt is idle.
func TestAClassBookedForTwoIsPlacedWhereThreeFit(t *testing.T) {
	for _, country := range []string{"PK", "SA", ""} {
		fleet, sent := placementFleet(t, testNode{id: "sfu-a", region: "sgp1", budget: 36000, reserved: 36000 - sizes[2] + 1},
			testNode{id: "sfu-b", region: "fra1", budget: 36000})
		placement, room := fleet.Place(mediaplane.PlacementRequest{EpisodeID: "episode-1", Country: country, Expected: 2})
		if !room || placement.Node != "sfu-b" || placement.Short || placement.Expected != 3 {
			t.Fatalf("a class booked for two from %q got %+v, want room for three on sfu-b in Frankfurt", country, placement)
		}
		<-sent.done
		if hold := sent.sent[0].Shape; hold.Participants != 3 {
			t.Fatalf("the node held room for %d, want 3", hold.Participants)
		}
	}
}

// When no region has room for the whole class, it starts where its first join fits nearest the caller.
func TestAShortPlacementStaysInTheNearestRegionWithRoomForAFirstJoin(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "sfu-a", region: "sgp1", budget: 36000, reserved: 30000},
		testNode{id: "sfu-b", region: "fra1", budget: 36000, reserved: 30000})
	placement := placeFrom(t, fleet, "EG", 6)
	if placement.Node != "sfu-b" || !placement.Short {
		t.Fatalf("an Episode of 6 from EG got %+v, want a short placement on sfu-b in Frankfurt", placement)
	}
	if _, room := fleet.Place(mediaplane.PlacementRequest{Country: "EG", Expected: 6}); !room {
		t.Fatal("a second call was refused while both regions hold a first join")
	}
}

// A window node has no region, so it takes a call only when no standing node in any region can.
func TestAWindowNodeTakesACallOnlyWhenNoStandingRegionCan(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "sfu-a", region: "sgp1", budget: 36000, reserved: 20000},
		testNode{id: "sfu-b", region: "fra1", budget: 36000, reserved: 35000}, testNode{id: "window-a", budget: 36000, window: true})
	if got := placeFrom(t, fleet, "SA", 4).Node; got != "sfu-a" {
		t.Fatalf("an Episode from SA went to %s, want sfu-a, the standing node in the next region", got)
	}
	full, _ := placementFleet(t, testNode{id: "sfu-a", region: "sgp1", budget: 36000, reserved: 35000},
		testNode{id: "sfu-b", region: "fra1", budget: 36000, reserved: 35000}, testNode{id: "window-a", budget: 36000, window: true})
	if got := placeFrom(t, full, "SA", 4).Node; got != "window-a" {
		t.Fatalf("an Episode from SA went to %s, want window-a once both standing nodes are full", got)
	}
}

// A CHALK_SFU_NODES value without regions places every call exactly as before, whatever its country.
func TestPlacementWithoutRegionsIgnoresTheCallersCountry(t *testing.T) {
	loads := [][]testNode{
		{{id: "sfu-a", budget: 36000, reserved: 4000}, {id: "sfu-b", budget: 36000, reserved: 24000}},
		{{id: "sfu-a", budget: 36000, reserved: 24000}, {id: "sfu-b", budget: 36000, reserved: 4000}},
		{{id: "sfu-a", budget: 36000, reserved: 34000}, {id: "sfu-b", budget: 36000, reserved: 33000}, {id: "window-a", budget: 36000, window: true}},
	}
	for index, nodes := range loads {
		for _, expected := range []int{0, 3, 8} {
			before, _ := placementFleet(t, nodes...)
			want, wantRoom := before.Place(mediaplane.PlacementRequest{Expected: expected})
			for _, country := range []string{"SA", "PK", "GB"} {
				fleet, _ := placementFleet(t, nodes...)
				got, room := fleet.Place(mediaplane.PlacementRequest{Expected: expected, Country: country})
				if got.Node != want.Node || got.Short != want.Short || room != wantRoom {
					t.Errorf("loads %d, Episode of %d from %s: got %+v, want %+v", index, expected, country, got, want)
				}
			}
		}
	}
}

// Each country is in one group only: a second entry would silently win or lose by map order.
func TestEachCountryHasOneRegionList(t *testing.T) {
	listed := 0
	for countries := range regionGroups {
		for _, country := range strings.Fields(countries) {
			listed++
			if len(country) != 2 || strings.ToUpper(country) != country {
				t.Errorf("%q is not an ISO 3166 code", country)
			}
		}
	}
	if listed != len(nearestRegions) {
		t.Fatalf("%d countries listed but %d in the table: a country is in two groups", listed, len(nearestRegions))
	}
}

// An unbooked call's size is a guess, so a region's preference never packs it onto a node that has
// little room left to grow while another standing node has plenty: Singapore holds the estimate of
// four here but would refuse the call's fifth person, while Frankfurt is idle. A booked call of the
// same estimate knows its size, so it still takes the nearer node.
func TestAnUnbookedCallLeavesTheNearestRegionWhenItHasLittleRoomToGrow(t *testing.T) {
	pool := func() *Fleet {
		fleet, _ := placementFleet(t, testNode{id: "sfu-a", region: "sgp1", budget: 36000, reserved: 25000}, testNode{id: "sfu-b", region: "fra1", budget: 36000})
		return fleet
	}
	if got := placeFrom(t, pool(), "PK", 0); got.Node != "sfu-b" {
		t.Errorf("an unbooked call from PK went to %s, want sfu-b: Singapore has no room to grow it", got.Node)
	}
	if got := placeFrom(t, pool(), "PK", 4); got.Node != "sfu-a" {
		t.Errorf("a booked call of 4 from PK went to %s, want sfu-a, the nearest region that holds it", got.Node)
	}
}

// The 10 December evening peak, with the pool split across regions and every caller in Pakistan:
// seven unbooked classes must still spread over both nodes, not pack onto Singapore.
func TestTheEveningPeakFromOneCountrySpreadsOverTheTaggedNodes(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "sfu-a", region: "sgp1", budget: 36000}, testNode{id: "sfu-b", region: "fra1", budget: 36000})
	classes := []int{6, 5, 5, 4, 4, 4, 3}
	nodes := make([]string, len(classes))
	for i := range classes {
		nodes[i] = placeFrom(t, fleet, "PK", 0).Node
	}
	reservation := func(node string) (total int) {
		for i, size := range classes {
			if nodes[i] == node {
				total += sizes[size-1]
			}
		}
		return total
	}
	for _, node := range []string{"sfu-a", "sfu-b"} {
		if total := reservation(node); total > 36000 || total == 0 {
			t.Errorf("%s carries %d packets/s when the classes fill out, want some, within its 36,000 (placed on %v)", node, total, nodes)
		}
	}
}

// Measured admission charges a class only its mandatory media, so the guess itself is small: six
// unbooked classes from one country must still leave each node room for them to fill out.
func TestUnbookedCallsSpreadOnMeasuredAdmissionCharges(t *testing.T) {
	charges := []int{1500, 1500, 2400, 3400, 4500, 5700, 7000, 8400, 9900, 11500, 13200, 15000, 16900, 18900, 21000, 23200}
	node := testNode{budget: 36000, admit: 32400, table: charges}
	near, far := node, node
	near.id, near.region, far.id, far.region = "sfu-a", "sgp1", "sfu-b", "fra1"
	fleet, _ := placementFleet(t, near, far)
	filled := map[string]int{}
	for _, size := range []int{7, 6, 7, 6, 6, 6} {
		filled[placeFrom(t, fleet, "PK", 0).Node] += charges[size-1]
	}
	for _, id := range []string{"sfu-a", "sfu-b"} {
		if total := filled[id]; total > 36000 || total == 0 {
			t.Errorf("%s is charged %d packets/s when the classes fill out, want some, within its 36,000 (%v)", id, total, filled)
		}
	}
}

// A fleet whose first node has no region has no home region to favour: a call with no country, or
// one the table lacks, is placed as it was before regions, not pushed to the tagged node.
func TestACountrylessCallStaysOnAnUntaggedHomeNode(t *testing.T) {
	for _, country := range []string{"", "XX"} {
		for _, expected := range []int{0, 6} {
			fleet, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000}, testNode{id: "sfu-c", region: "fra1", budget: 36000})
			if got := placeFrom(t, fleet, country, expected); got.Node != "sfu-a" {
				t.Errorf("an Episode of %d from %q went to %s, want the untagged home node sfu-a", expected, country, got.Node)
			}
		}
	}
}

// Singapore is nearer than Bangalore for Kuwait and Turkey (158 and 191 ms against 220 and 238), so
// when Frankfurt cannot take the call, Singapore takes it even though Bangalore is listed before it.
func TestKuwaitAndTurkeyFallBackToSingaporeBeforeBangalore(t *testing.T) {
	for _, country := range []string{"KW", "TR"} {
		fleet, _ := placementFleet(t, testNode{id: "sfu-a", region: "blr1", budget: 36000}, testNode{id: "sfu-b", region: "sgp1", budget: 36000}, testNode{id: "sfu-c", region: "fra1", budget: 36000, reserved: 35000})
		if got := placeFrom(t, fleet, country, 6); got.Region != "sgp1" {
			t.Errorf("an Episode from %s with Frankfurt full went to %q, want sgp1", country, got.Region)
		}
	}
}

// On a fleet with no regions, an unbooked call goes to the node with the most room whatever its size:
// the 36,000 node here has 24,000 free and the 22,000 node 22,000, and the same estimate costs 7,000
// on both, so the larger node must not be set aside because its largest Episode is larger.
func TestAnUnbookedCallTakesTheRoomierNodeWhateverItsSize(t *testing.T) {
	small := make([]int, len(sizes))
	for i, packets := range sizes {
		small[i] = min(packets, 22000)
	}
	fleet, _ := placementFleet(t, testNode{id: "sfu-a", budget: 22000, table: small}, testNode{id: "sfu-b", budget: 36000, reserved: 12000})
	if got := placeFrom(t, fleet, "", 0); got.Node != "sfu-b" {
		t.Errorf("an unbooked call went to %s, want sfu-b, the node with the most room", got.Node)
	}
}

// A node's running classes may grow past its budget. It is then full for a new class, so the class goes
// to a farther node with room, and with no such node it is refused rather than added to the full one.
func TestANodeChargedPastItsBudgetGetsNoNewClass(t *testing.T) {
	over := testNode{id: "sfu-a", region: "sgp1", budget: 36000, reserved: 45000, admit: 32400, actual: 7000}
	for _, expected := range []int{0, 3} {
		fleet, _ := placementFleet(t, over, testNode{id: "sfu-c", region: "fra1", budget: 36000})
		if got := placeFrom(t, fleet, "PK", expected); got.Node != "sfu-c" {
			t.Errorf("an Episode of %d went to %s, want sfu-c, the only node with room", expected, got.Node)
		}
		alone, _ := placementFleet(t, over)
		if got, room := alone.Place(mediaplane.PlacementRequest{Expected: expected}); room {
			t.Errorf("an Episode of %d was placed on %s, which is past its budget", expected, got.Node)
		}
	}
}
