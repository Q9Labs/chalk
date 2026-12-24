package chalksfu

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// An unbooked class is charged and held as its first join, so a 36,000 node takes as many idle
// unbooked Episodes in a burst as first joins fit, and no guessed hold turns one away.
func TestAnUnbookedClassHoldsOnlyItsFirstJoin(t *testing.T) {
	fleet, sent := placementFleet(t, testNode{id: "sfu-a", budget: 36000})
	burst := 36000 / sizes[0]
	for index := range burst {
		placement, room := fleet.Place(mediaplane.PlacementRequest{TenantID: "tenant-1", EpisodeID: fmt.Sprint("episode-", index)})
		if !room || placement.Expected != mediaplane.DefaultExpectedParticipants {
			t.Fatalf("unbooked class %d placed %+v (room %v)", index, placement, room)
		}
		<-sent.done
		if hold := sent.sent[index]; hold.Shape.Participants != 1 || hold.TTLSeconds != int(inflightTTL/time.Second) {
			t.Fatalf("unbooked class %d is held as %+v, want one Participant for %s", index, hold, inflightTTL)
		}
	}
	fleet.mu.Lock()
	charged, _ := fleet.charged("sfu-a", fleet.loads["sfu-a"])
	fleet.mu.Unlock()
	if charged != burst*sizes[0] {
		t.Fatalf("charged %d, want %d first joins (%d)", charged, burst, burst*sizes[0])
	}
	if placement, room := fleet.Place(mediaplane.PlacementRequest{}); room || placement.Reason != mediaplane.PlacementOverflowNoRoom {
		t.Fatalf("one more class placed %+v (room %v), want overflow_no_room", placement, room)
	}
}

// A placed Episode gets a node hold at its expected size, and once a probe read after the hold's
// acknowledgement arrives the local charge stops counting, so the node's reservedPackets is the one
// record.
func TestAPlacementHoldsItsExpectedSizeOnTheNode(t *testing.T) {
	node := testNode{id: "sfu-a", budget: 36000}
	fleet, sent := placementFleet(t, node)
	placement, _ := fleet.Place(mediaplane.PlacementRequest{TenantID: "tenant-1", EpisodeID: "episode-1", Expected: 6})
	if placement.Expected != 6 {
		t.Fatalf("placed %+v, want the booked six", placement)
	}
	<-sent.done
	hold := sent.sent[0]
	if hold.Shape.Participants != 6 || hold.Generation != 1 || hold.AllocationGeneration != nil || hold.PacketCeiling != 0 ||
		hold.TTLSeconds != protocol.MaxReservationTTLSeconds || hold.TenantID != "tenant-1" || hold.EpisodeID != "episode-1" {
		t.Fatalf("hold %+v", hold)
	}
	fleet.mu.Lock()
	before, _ := fleet.charged(placement.Node, fleet.loads[placement.Node])
	fleet.mu.Unlock()
	if before != sizes[5] {
		t.Fatalf("charged %d before the hold shows, want %d", before, sizes[5])
	}
	for deadline := time.Now().Add(time.Second); ; time.Sleep(time.Millisecond) {
		fleet.mu.Lock()
		held := !fleet.inflight[placement.Node][0].heldAt.IsZero()
		fleet.mu.Unlock()
		if held {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the hold's acknowledgement was never recorded")
		}
	}
	node.reserved = sizes[5]
	fleet.probe(node, time.Now().Add(2*probeTimeout))
	fleet.mu.Lock()
	after, _ := fleet.charged(placement.Node, fleet.loads[placement.Node])
	fleet.mu.Unlock()
	if after != 0 {
		t.Fatalf("charged %d after a probe shows the hold, want 0", after)
	}
}

// A short placement holds only its first join: the node cannot hold the class, so charging the
// whole class would refuse other classes whose first joins fit, and a hold of it would only be refused.
func TestAShortPlacementChargesOnlyItsFirstJoin(t *testing.T) {
	fleet, sent := placementFleet(t, testNode{id: "sfu-a", budget: 36000, reserved: 30000})
	placement, room := fleet.Place(mediaplane.PlacementRequest{TenantID: "tenant-1", EpisodeID: "episode-1", Expected: 8})
	if !room || !placement.Short {
		t.Fatalf("placed %+v (room %v), want short", placement, room)
	}
	<-sent.done
	fleet.mu.Lock()
	charged, _ := fleet.charged("sfu-a", fleet.loads["sfu-a"])
	fleet.mu.Unlock()
	if hold := sent.sent[0]; charged != sizes[0] || hold.Shape.Participants != 1 {
		t.Fatalf("charged %d with hold %+v, want only the first join (%d)", charged, hold, sizes[0])
	}
}

// A node that refuses a placement hold holds only what joins reserve, so the local charge drops to
// the first join instead of keeping the whole class for inflightTTL.
func TestARefusedHoldStopsChargingTheWholeClass(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000})
	refused := make(chan struct{})
	fleet.reserveHold = func(context.Context, *Adapter, protocol.ReserveEpisodeRequest) error {
		defer close(refused)
		return mediaplane.ErrProviderRateLimited
	}
	fleet.Place(mediaplane.PlacementRequest{TenantID: "tenant-1", EpisodeID: "episode-1", Expected: 8})
	<-refused
	for deadline := time.Now().Add(time.Second); ; time.Sleep(time.Millisecond) {
		fleet.mu.Lock()
		charged, _ := fleet.charged("sfu-a", fleet.loads["sfu-a"])
		fleet.mu.Unlock()
		if charged == sizes[0] {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("charged %d after the refusal, want the first join %d", charged, sizes[0])
		}
	}
}
