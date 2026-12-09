package chalksfu

import (
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

// productionSizes is what a 2 vCPU node (budget 36,000 packets/s) reserves for 1 to 16
// Participants at the SFU's default costs.
var productionSizes = []int{3480, 3480, 7170, 11520, 11520, 11520, 20230, 24960, 30150, 35800, 36000, 36000, 36000, 36000, 36000, 36000}

func placementFleet(t *testing.T, rooms map[string]int, order ...string) *Fleet {
	t.Helper()
	fleet := &Fleet{
		standbys: map[string]bool{},
		loads:    map[string]nodeLoad{},
		verdicts: map[string]verdict{},
		inflight: map[string][]inflightPlacement{},
	}
	for _, node := range order {
		fleet.placementOrder = append(fleet.placementOrder, &Adapter{node: node})
		fleet.verdicts[node] = verdictCompatible
		fleet.loads[node] = nodeLoad{room: rooms[node], episode: productionSizes[0], sizes: productionSizes, incarnation: "a1b2c3d4", at: time.Now()}
	}
	return fleet
}

func TestPlaceKeepsRoomForAnEarlierClassesLatecomers(t *testing.T) {
	// 8 Dec 17:25: three booked classes started on one empty node within 21 s, each sized for its
	// first join, and grew until their latecomers were refused.
	fleet := placementFleet(t, map[string]int{"sgp1-a": 36000}, "sgp1-a")
	first, room := fleet.Place(mediaplane.PlacementDemand{EpisodeID: "e1", Expected: 8})
	if !room || first.Node != "sgp1-a" || first.Short {
		t.Fatalf("first class = %+v room=%v, want placed whole on sgp1-a", first, room)
	}
	due := []mediaplane.PlacementPromise{{EpisodeID: "e1", Node: "sgp1-a", Expected: 8}}

	waiting, room := fleet.Place(mediaplane.PlacementDemand{EpisodeID: "e2", Expected: 6, Promises: due, StartingWindowNodes: 1})
	if room || !waiting.Short || waiting.Reason != mediaplane.PlacementOverflowNoRoom {
		t.Fatalf("second class with a node booting = %+v room=%v, want refused to wait for it", waiting, room)
	}

	short, room := fleet.Place(mediaplane.PlacementDemand{EpisodeID: "e2", Expected: 6, Promises: due})
	if !room || short.Node != "sgp1-a" || !short.Short {
		t.Fatalf("second class with nothing booting = %+v room=%v, want placed short where its first join fits", short, room)
	}
}

func TestPlaceSkipsANodeWithoutRoomForTheRoster(t *testing.T) {
	fleet := placementFleet(t, map[string]int{"a": 20000, "b": 36000}, "a", "b")
	placement, room := fleet.Place(mediaplane.PlacementDemand{EpisodeID: "e1", Expected: 8})
	if !room || placement.Node != "b" || placement.Short {
		t.Fatalf("placement = %+v room=%v, want b, the first node with room for 8", placement, room)
	}
}

func TestPlaceWithoutABookingOrSizesTakesTheFirstJoinsRoom(t *testing.T) {
	fleet := placementFleet(t, map[string]int{"a": 5000, "b": 36000}, "a", "b")
	if placement, room := fleet.Place(mediaplane.PlacementDemand{EpisodeID: "e1"}); !room || placement.Node != "a" || placement.Short {
		t.Fatalf("unbooked = %+v room=%v, want first fit a", placement, room)
	}

	older := placementFleet(t, map[string]int{"a": 5000}, "a")
	load := older.loads["a"]
	load.sizes = nil // a node that predates the size table
	older.loads["a"] = load
	if placement, room := older.Place(mediaplane.PlacementDemand{EpisodeID: "e1", Expected: 8}); !room || placement.Node != "a" || placement.Short {
		t.Fatalf("older node = %+v room=%v, want placed as before", placement, room)
	}
}

func TestPlaceCountsAPlacedClassOnceAndReleasesWhatHasJoined(t *testing.T) {
	fleet := placementFleet(t, map[string]int{"a": 36000}, "a")
	if _, room := fleet.Place(mediaplane.PlacementDemand{EpisodeID: "e1", Expected: 6}); !room {
		t.Fatal("first class refused")
	}
	// Once committed, the class's promise replaces its in-flight charge: 36,000 - 11,520 leaves room for a second 6.
	due := []mediaplane.PlacementPromise{{EpisodeID: "e1", Node: "a", Expected: 6}}
	if placement, room := fleet.Place(mediaplane.PlacementDemand{EpisodeID: "e2", Expected: 6, Promises: due}); !room || placement.Short {
		t.Fatalf("second class = %+v room=%v, want placed whole", placement, room)
	}

	// Everyone booked has joined: the probe's reservation covers it and nothing more is promised.
	joined := placementFleet(t, map[string]int{"a": 36000 - 11520}, "a")
	full := []mediaplane.PlacementPromise{{EpisodeID: "e1", Node: "a", Expected: 6, Live: 6}}
	if placement, room := joined.Place(mediaplane.PlacementDemand{EpisodeID: "e3", Expected: 7, Promises: full}); !room || placement.Short {
		t.Fatalf("after the roster joined = %+v room=%v, want a 7 placed whole in the 24,480 left", placement, room)
	}
}

func TestPlaceNeverRefusesAFirstJoinForRoomOnlyPromised(t *testing.T) {
	// Two booked classes have promised more than the node holds, but nobody has joined yet. A third
	// class still starts where its first join fits; promised room only steers booked classes.
	fleet := placementFleet(t, map[string]int{"a": 36000}, "a")
	due := []mediaplane.PlacementPromise{{EpisodeID: "e1", Node: "a", Expected: 8}, {EpisodeID: "e2", Node: "a", Expected: 6}}
	placement, room := fleet.Place(mediaplane.PlacementDemand{EpisodeID: "e3", Expected: 3, Promises: due})
	if !room || placement.Node != "a" || !placement.Short {
		t.Fatalf("third class = %+v room=%v, want placed short on a", placement, room)
	}
	if placement, room := fleet.Place(mediaplane.PlacementDemand{EpisodeID: "e4", Promises: due}); !room || placement.Node != "a" {
		t.Fatalf("unbooked call = %+v room=%v, want placed on a", placement, room)
	}
}
