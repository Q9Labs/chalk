package chalksfu

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
)

// growthDirectory is a window directory with no window nodes whose controller says what growth does.
func growthDirectory(growth func(context.Context) (sfufleet.Growth, error)) WindowDirectory {
	return WindowDirectory{List: func(context.Context) ([]sfufleet.Route, error) { return nil, nil }, Growth: growth}
}

func refuse(t *testing.T, fleet *Fleet) mediaplane.Placement {
	t.Helper()
	placement, room := fleet.Place(mediaplane.PlacementRequest{Expected: 4})
	if room {
		t.Fatalf("a call found room on a full fleet: %+v", placement)
	}
	return placement
}

// A call that finds every node full waits while the window controller adds room, for as long as the
// newest booting node still needs to take calls, and is refused as an overflow when the controller
// cannot add any.
func TestAFullFleetAsksACallToWaitOnlyWhileRoomIsComing(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000, reserved: 36000})
	if got := refuse(t, fleet).Reason; got != mediaplane.PlacementOverflowNoRoom {
		t.Fatalf("with no window controller a full fleet answered %s, want %s", got, mediaplane.PlacementOverflowNoRoom)
	}
	started := time.Now().Add(-20 * time.Second)
	growth := sfufleet.Growth{CanGrow: true, NewestStart: started}
	fleet.LoadWindowNodes(growthDirectory(func(context.Context) (sfufleet.Growth, error) { return growth, nil }))
	fleet.refreshWindows(context.Background())
	placement := refuse(t, fleet)
	if placement.Reason != mediaplane.PlacementCapacityWait || placement.Node != "" {
		t.Fatalf("with a node booting a full fleet answered %+v, want capacity_wait and no node", placement)
	}
	// A node 20 s into a 60 s boot takes calls in about 40 s; a call waits at most longestWait.
	if placement.Wait != longestWait {
		t.Fatalf("a call waited %s for a node started 20 s ago, want %s", placement.Wait, longestWait)
	}
	growth = sfufleet.Growth{CanGrow: false, NewestStart: started}
	fleet.refreshWindows(context.Background())
	if got := refuse(t, fleet).Reason; got != mediaplane.PlacementOverflowNoRoom {
		t.Fatalf("a controller that cannot grow left a full fleet answering %s, want %s", got, mediaplane.PlacementOverflowNoRoom)
	}
}

// A call's wait follows the newest booting node: until it should take calls, no shorter than
// shortestWait once it is late, and firstWait before any node starts.
func TestACallWaitsUntilTheNewestNodeShouldTakeCalls(t *testing.T) {
	now := time.Now()
	for _, test := range []struct {
		started time.Time
		want    time.Duration
	}{
		{time.Time{}, firstWait},
		{now.Add(-50 * time.Second), 10 * time.Second},
		{now.Add(-90 * time.Second), shortestWait},
		{now, longestWait},
	} {
		reading := growthReading{Growth: sfufleet.Growth{CanGrow: true, NewestStart: test.started}, at: now}
		if got, ok := reading.waitFor(now); !ok || got != test.want {
			t.Errorf("a node started %s ago asked for a wait of %s (%v), want %s", now.Sub(test.started), got, ok, test.want)
		}
	}
	stale := growthReading{Growth: sfufleet.Growth{CanGrow: true}, at: now.Add(-probeFreshness - time.Second)}
	if _, ok := stale.waitFor(now); ok {
		t.Error("a growth reading older than probeFreshness asked a call to wait")
	}
}

// A failed growth read says nothing: the next call that finds no room is refused, not told to wait
// for a node the replica cannot see coming.
func TestAFailedGrowthReadRefusesInsteadOfWaiting(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000, reserved: 36000})
	failing := false
	fleet.LoadWindowNodes(growthDirectory(func(context.Context) (sfufleet.Growth, error) {
		if failing {
			return sfufleet.Growth{}, errors.New("database unavailable")
		}
		return sfufleet.Growth{CanGrow: true}, nil
	}))
	fleet.refreshWindows(context.Background())
	if got := refuse(t, fleet); got.Reason != mediaplane.PlacementCapacityWait || got.Wait != firstWait {
		t.Fatalf("before any node starts a full fleet answered %+v, want capacity_wait for %s", got, firstWait)
	}
	failing = true
	fleet.refreshWindows(context.Background())
	if got := refuse(t, fleet).Reason; got != mediaplane.PlacementOverflowNoRoom {
		t.Fatalf("after a failed growth read a full fleet answered %s, want %s", got, mediaplane.PlacementOverflowNoRoom)
	}
}

// Waiting helps only when the fleet answers but has no room: with no node answering ready the call
// is refused as an overflow even while room is coming, so that outage still pages.
func TestAFleetThatDoesNotAnswerNeverAsksACallToWait(t *testing.T) {
	fleet, _ := placementFleet(t)
	fleet.LoadWindowNodes(growthDirectory(func(context.Context) (sfufleet.Growth, error) { return sfufleet.Growth{CanGrow: true}, nil }))
	fleet.refreshWindows(context.Background())
	if got := refuse(t, fleet).Reason; got != mediaplane.PlacementOverflowNodeUnavailable {
		t.Fatalf("a fleet with no answering node answered %s, want %s", got, mediaplane.PlacementOverflowNodeUnavailable)
	}
}

// A call told to wait asks again after its jittered wait, by which time the controller's new node
// answers ready, and lands on that node instead of waiting again.
func TestACallThatWaitedLandsOnTheNewNodeWhenItAsksAgain(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000, reserved: 36000})
	fleet.LoadWindowNodes(growthDirectory(func(context.Context) (sfufleet.Growth, error) {
		return sfufleet.Growth{CanGrow: true, NewestStart: time.Now().Add(-40 * time.Second)}, nil
	}))
	fleet.refreshWindows(context.Background())
	waited := refuse(t, fleet)
	if waited.Reason != mediaplane.PlacementCapacityWait {
		t.Fatalf("with a node booting a full fleet answered %+v, want capacity_wait", waited)
	}
	// A node 40 s into a 60 s boot should take calls in about 20 s, so the call comes back about then.
	if waited.Wait < 19*time.Second || waited.Wait > 20*time.Second {
		t.Fatalf("a call waited %s for a node due in about 20 s", waited.Wait)
	}
	node := testNode{id: mediaplane.WindowNodePrefix + "b", budget: 36000, window: true}
	fleet.mu.Lock()
	fleet.windows = append(fleet.windows, windowAdapter{Route: sfufleet.Route{ID: node.id, Accepting: true}, adapter: &Adapter{node: node.id}})
	fleet.rebuildPlacement()
	fleet.mu.Unlock()
	fleet.probe(node, time.Now())
	if landed := place(t, fleet, 4); landed.Node != node.id {
		t.Fatalf("the call that waited landed on %q, want the new node %q", landed.Node, node.id)
	}
}
