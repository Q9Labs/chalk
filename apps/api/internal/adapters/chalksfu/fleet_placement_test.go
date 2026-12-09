package chalksfu

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// sizes is the episodePackets table a production SFU (config.Load's defaults: one camera per
// Participant) publishes on a 36,000 packets/s node, for 1 to 16 Participants.
var sizes = []int{2100, 2100, 4200, 7000, 10500, 11520, 12250, 15120, 18270, 21700, 25410, 29400, 33670, 36000, 36000, 36000}

type testNode struct {
	id       string
	budget   int
	reserved int
	window   bool
	guarded  bool
	oldNode  bool  // predates episodePackets
	table    []int // the node's episodePackets when not the default table
}

type holds struct {
	mu   sync.Mutex
	sent []protocol.ReserveEpisodeRequest
	done chan struct{}
}

func placementFleet(t *testing.T, nodes ...testNode) (*Fleet, *holds) {
	t.Helper()
	sent := &holds{done: make(chan struct{}, 16)}
	fleet := &Fleet{
		loads: map[string]nodeLoad{}, seen: map[string]sighting{}, verdicts: map[string]verdict{}, inflight: map[string][]*charge{},
		reserveHold: func(_ context.Context, _ *Adapter, request protocol.ReserveEpisodeRequest) error {
			sent.mu.Lock()
			sent.sent = append(sent.sent, request)
			sent.mu.Unlock()
			sent.done <- struct{}{}
			return nil
		},
	}
	for _, node := range nodes {
		adapter := &Adapter{node: node.id}
		if node.window {
			fleet.windows = append(fleet.windows, windowAdapter{Route: sfufleet.Route{ID: node.id, Accepting: true}, adapter: adapter})
		} else {
			fleet.nodes = append(fleet.nodes, adapter)
		}
	}
	fleet.rebuildPlacement()
	for _, node := range nodes {
		fleet.probe(node, time.Now())
	}
	return fleet, sent
}

func (f *Fleet) probe(node testNode, at time.Time) {
	ready := protocol.ReadyResponse{
		Protocol: protocol.WireProtocol, NodeIncarnation: "0a1b2c3d", PacketBudget: node.budget, ReservedPackets: node.reserved,
		NewEpisodePackets: sizes[0], EpisodePackets: sizes,
	}
	if node.table != nil {
		ready.EpisodePackets = node.table
	}
	if node.oldNode {
		ready.EpisodePackets = nil
	}
	if node.guarded {
		ready.Host.AdmissionReason = "cpu_steal"
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.record(context.Background(), node.id, ready, at)
}

func place(t *testing.T, fleet *Fleet, expected int) mediaplane.Placement {
	t.Helper()
	placement, room := fleet.Place(mediaplane.PlacementRequest{Expected: expected})
	if !room {
		t.Fatalf("a class of %d found no node: %+v", expected, placement)
	}
	return placement
}

// The 8 December incident: classes of 8, 6 and 3 started within seconds on two 36,000 packets/s
// nodes. Sized by their first join they all went to one node, which then could not hold them (43,650
// with the two cameras per Participant of the day). Sized by their bookings, every arrival order
// fits with no short placement and no node over budget.
func TestBookedClassesOfTheEighthOfDecemberSplitAcrossTheStandingNodes(t *testing.T) {
	for _, order := range [][]int{{8, 6, 3}, {8, 3, 6}, {6, 8, 3}, {6, 3, 8}, {3, 8, 6}, {3, 6, 8}} {
		fleet, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000}, testNode{id: "sfu-b", budget: 36000})
		charged := map[string]int{}
		for _, size := range order {
			placement := place(t, fleet, size)
			if placement.Short || placement.Expected != size {
				t.Fatalf("order %v: class of %d placed %+v", order, size, placement)
			}
			charged[placement.Node] += sizes[placement.Expected-1]
		}
		if charged["sfu-a"] > 36000 || charged["sfu-b"] > 36000 {
			t.Fatalf("order %v overfills a node: %v", order, charged)
		}
	}
}

// Best fit packs a small class onto the node with the least room that still holds it, so the
// other node keeps room for a large class.
func TestASmallClassGoesToTheFullestNodeThatHoldsIt(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000}, testNode{id: "sfu-b", budget: 36000, reserved: 24000})
	if got := place(t, fleet, 3).Node; got != "sfu-b" {
		t.Fatalf("class of 3 went to %s, want the fuller sfu-b", got)
	}
	if got := place(t, fleet, 8).Node; got != "sfu-a" {
		t.Fatalf("class of 8 went to %s, want sfu-a, the only node it fits", got)
	}
}

// Each node's budget comes from its own /readyz, so a smaller node first in order is skipped for a
// class only the larger node holds.
func TestPlacementReadsEachNodesOwnBudget(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "sfu-small", budget: 22000}, testNode{id: "sfu-large", budget: 36000})
	if got := place(t, fleet, 12).Node; got != "sfu-large" {
		t.Fatalf("class of 12 (29,400) went to %s, want sfu-large", got)
	}
	if got := place(t, fleet, 0).Node; got != "sfu-small" {
		t.Fatalf("unbooked class went to %s, want sfu-small, the fuller fit", got)
	}
}

// On a tie a standing node wins, so window nodes empty first.
func TestStandingNodesWinTiesOverWindowNodes(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "window-a", budget: 36000, window: true}, testNode{id: "sfu-a", budget: 36000})
	if got := place(t, fleet, 4).Node; got != "sfu-a" {
		t.Fatalf("tie went to %s, want the standing sfu-a", got)
	}
}

// An unbooked class is charged and held as its first join, so a 36,000 node takes as many idle
// unbooked Episodes in a burst as first joins fit, as before sizing, and no guessed hold turns one away.
func TestAnUnbookedClassHoldsOnlyItsFirstJoin(t *testing.T) {
	fleet, sent := placementFleet(t, testNode{id: "sfu-a", budget: 36000})
	burst := 36000 / sizes[0]
	for index := range burst {
		placement, room := fleet.Place(mediaplane.PlacementRequest{TenantID: "tenant-1", EpisodeID: fmt.Sprint("episode-", index)})
		if !room || placement.Expected != mediaplane.DefaultExpectedParticipants {
			t.Fatalf("unbooked class %d placed %+v (room %v)", index, placement, room)
		}
	}
	fleet.mu.Lock()
	charged, _ := fleet.charged("sfu-a", fleet.loads["sfu-a"])
	fleet.mu.Unlock()
	if charged != burst*sizes[0] || len(sent.sent) != 0 {
		t.Fatalf("charged %d with holds %+v, want %d first joins (%d) and no hold", charged, sent.sent, burst, burst*sizes[0])
	}
	if placement, room := fleet.Place(mediaplane.PlacementRequest{}); room || placement.Reason != mediaplane.PlacementOverflowNoRoom {
		t.Fatalf("one more class placed %+v (room %v), want overflow_no_room", placement, room)
	}
}

// When nothing holds the expected size the class starts where its first join fits and the
// placement is marked short, which is what today's first-join placement did, so nothing new is
// refused.
func TestAClassNoNodeHoldsStartsShortWhereItsFirstJoinFits(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000, reserved: 30000}, testNode{id: "sfu-b", budget: 36000, reserved: 26000})
	placement := place(t, fleet, 8)
	if !placement.Short || placement.Node != "sfu-a" {
		t.Fatalf("class of 8 placed %+v, want short on sfu-a, the fullest node its first join fits", placement)
	}
	full, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000, reserved: 35000})
	if placement, room := full.Place(mediaplane.PlacementRequest{Expected: 8}); room || placement.Reason != mediaplane.PlacementOverflowNoRoom {
		t.Fatalf("a full node placed %+v (room %v), want overflow_no_room", placement, room)
	}
}

// A node whose host guard is closed takes no class, whatever room it has.
func TestAGuardedNodeTakesNoClass(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000, guarded: true}, testNode{id: "sfu-b", budget: 36000, reserved: 30000})
	placement := place(t, fleet, 4)
	if placement.Node != "sfu-b" || !placement.Short {
		t.Fatalf("placed %+v, want short on sfu-b with sfu-a guarded", placement)
	}
}

// A node that predates episodePackets is sized by its first join, as before.
func TestAnOlderNodeIsSizedByItsFirstJoin(t *testing.T) {
	fleet, sent := placementFleet(t, testNode{id: "sfu-a", budget: 10000, oldNode: true})
	placement, room := fleet.Place(mediaplane.PlacementRequest{TenantID: "tenant-1", EpisodeID: "episode-1", Expected: 8})
	if !room || placement.Short {
		t.Fatalf("older node placed %+v (room %v), want a normal placement by first join", placement, room)
	}
	if len(sent.sent) != 0 {
		t.Fatalf("an older node got a hold it cannot size: %+v", sent.sent)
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
// whole class would refuse other classes whose first joins fit, and a hold would only be refused.
func TestAShortPlacementChargesOnlyItsFirstJoin(t *testing.T) {
	fleet, sent := placementFleet(t, testNode{id: "sfu-a", budget: 36000, reserved: 30000})
	placement, room := fleet.Place(mediaplane.PlacementRequest{TenantID: "tenant-1", EpisodeID: "episode-1", Expected: 8})
	if !room || !placement.Short {
		t.Fatalf("placed %+v (room %v), want short", placement, room)
	}
	fleet.mu.Lock()
	charged, _ := fleet.charged("sfu-a", fleet.loads["sfu-a"])
	fleet.mu.Unlock()
	if charged != sizes[0] || len(sent.sent) != 0 {
		t.Fatalf("charged %d with holds %+v, want only the first join (%d) and no hold", charged, sent.sent, sizes[0])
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

// A node whose table ends before the class's size refuses that class's later joins on mandatory
// media, so it is never a full fit for it, even with room to spare.
func TestANodeThatCannotAdmitTheClassIsNotAFullFit(t *testing.T) {
	// A 22,000 node whose mandatory media rules out classes past 14 (a higher camera cost, say)
	// publishes a table that ends there.
	table := make([]int, 14)
	for i := range table {
		table[i] = min(sizes[i], 22000)
	}
	small := testNode{id: "sfu-a", budget: 22000, table: table}
	fleet, _ := placementFleet(t, small, testNode{id: "sfu-b", budget: 36000})
	if placement := place(t, fleet, 15); placement.Node != "sfu-b" || placement.Short {
		t.Fatalf("a class of 15 placed %+v, want a full fit on sfu-b", placement)
	}
	alone, _ := placementFleet(t, small)
	if placement := place(t, alone, 15); placement.Node != "sfu-a" || !placement.Short {
		t.Fatalf("a class of 15 on the small node alone placed %+v, want short", placement)
	}
}
