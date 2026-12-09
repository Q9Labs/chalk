package chalksfu

import (
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
)

// An unbooked class's guessed growth keeps a booked class off its node while another node has room:
// on two empty 36,000 nodes, a booked class of 13 (33,670) after an unbooked class on sfu-a goes to
// sfu-b, so the unbooked class can still grow to four (7,000) beside it. Without the growth, sfu-a
// would be the best fit.
func TestABookedClassLeavesAnUnbookedClassRoomToGrow(t *testing.T) {
	fleet, sent := placementFleet(t, testNode{id: "sfu-a", budget: 36000}, testNode{id: "sfu-b", budget: 36000})
	if got := place(t, fleet, 0).Node; got != "sfu-a" {
		t.Fatalf("unbooked class went to %s, want sfu-a", got)
	}
	if placement := place(t, fleet, 13); placement.Node != "sfu-b" || placement.Short {
		t.Fatalf("booked class of 13 placed %+v, want a full fit on sfu-b", placement)
	}
	fleet.mu.Lock()
	packets, growth := fleet.charged("sfu-a", fleet.loads["sfu-a"])
	fleet.mu.Unlock()
	if packets != sizes[0] || growth != sizes[3]-sizes[0] || len(sent.sent) != 0 {
		t.Fatalf("sfu-a charged %d with growth %d and holds %+v, want the first join, the rest of four as growth and no hold", packets, growth, sent.sent)
	}
}

// Guessed growth never turns a class away: when it is all that fills the node, the next class still
// starts short where its first join fits, and once growthTTL passes it no longer counts.
func TestGuessedGrowthNeverRefusesAFirstJoin(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000})
	for unbooked := 0; !place(t, fleet, 0).Short; unbooked++ {
		if unbooked == 36000/sizes[0] {
			t.Fatal("guessed growth never filled the node")
		}
	}
	if placement := place(t, fleet, 4); placement.Node != "sfu-a" || !placement.Short {
		t.Fatalf("a booked class of 4 after the node's room went to guesses placed %+v, want short on sfu-a", placement)
	}
	fleet.mu.Lock()
	for _, entry := range fleet.inflight["sfu-a"] {
		entry.at = time.Now().Add(-growthTTL - time.Second)
	}
	fleet.mu.Unlock()
	if placement, room := fleet.Place(mediaplane.PlacementRequest{Expected: 8}); !room || placement.Short {
		t.Fatalf("a class of 8 after the guesses expired placed %+v (room %v), want a full fit", placement, room)
	}
}
