package chalksfu

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

// sizes is the episodePackets table production SFUs published on a 36,000 packets/s node, for 1 to 16
// Participants, before measured admission charged a class only its mandatory media: each class's
// whole peak. Placement treats any table the same way, and the incidents below ran on this one.
var sizes = []int{2100, 2100, 4200, 7000, 10500, 11520, 12250, 15120, 18270, 21700, 25410, 29400, 33670, 36000, 36000, 36000}

type testNode struct {
	id       string
	budget   int
	reserved int
	window   bool
	standing bool // a window node the controller keeps as a standing node in its region
	guarded  bool
	draining bool
	region   string
	oldNode  bool  // predates episodePackets
	admit    int   // the measured line it reports, zero on a node that predates measured admission
	actual   int   // the packets/s it forwards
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
		adapter := &Adapter{node: node.id, region: node.region}
		if node.window {
			fleet.windows = append(fleet.windows, windowAdapter{Route: sfufleet.Route{ID: node.id, Accepting: true, Region: node.region, Standing: node.standing}, adapter: adapter})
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
		NewEpisodePackets: sizes[0], EpisodePackets: sizes, AdmitPackets: node.admit, ActualPackets: node.actual,
	}
	if node.table != nil {
		ready.EpisodePackets = node.table
	}
	if node.oldNode {
		ready.EpisodePackets = nil
	}
	ready.Draining = node.draining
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
		t.Fatalf("an Episode of %d found no node: %+v", expected, placement)
	}
	return placement
}

// The 8 December incident: Episodes of 8, 6 and 3 started within seconds on two 36,000 packets/s
// nodes. Sized by their first join they all went to one node, which then could not hold them (43,650
// with the two cameras per Participant of the day). Sized by their bookings, every arrival order
// fits with no short placement and no node over budget.
func TestBookedEpisodesOfTheEighthOfDecemberSplitAcrossTheStandingNodes(t *testing.T) {
	for _, order := range [][]int{{8, 6, 3}, {8, 3, 6}, {6, 8, 3}, {6, 3, 8}, {3, 8, 6}, {3, 6, 8}} {
		fleet, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000}, testNode{id: "sfu-b", budget: 36000})
		charged := map[string]int{}
		for _, size := range order {
			placement := place(t, fleet, size)
			if placement.Short || placement.Expected != size {
				t.Fatalf("order %v: Episode of %d placed %+v", order, size, placement)
			}
			charged[placement.Node] += sizes[placement.Expected-1]
		}
		if charged["sfu-a"] > 36000 || charged["sfu-b"] > 36000 {
			t.Fatalf("order %v overfills a node: %v", order, charged)
		}
	}
}

// Best fit packs a small Episode onto the node with the least room that still holds it, so the
// other node keeps room for a large Episode.
func TestASmallEpisodeGoesToTheFullestNodeThatHoldsIt(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000}, testNode{id: "sfu-b", budget: 36000, reserved: 24000})
	if got := place(t, fleet, 3).Node; got != "sfu-b" {
		t.Fatalf("Episode of 3 went to %s, want the fuller sfu-b", got)
	}
	if got := place(t, fleet, 8).Node; got != "sfu-a" {
		t.Fatalf("Episode of 8 went to %s, want sfu-a, the only node it fits", got)
	}
}

// A node admits only while what it forwards plus a new Episode's charge stays under its measured
// line, so placement reads that line beside the charges. sfu-a has charged little but forwards near
// its line, so a booked class of four (7,000) goes to sfu-b although best fit on charges alone would
// pick the fuller sfu-a. A node that reports no line is placed on its charges, as before.
func TestPlacementReadsTheMeasuredLine(t *testing.T) {
	fleet, _ := placementFleet(t,
		testNode{id: "sfu-a", budget: 36000, reserved: 10000, admit: 32400, actual: 31000},
		testNode{id: "sfu-b", budget: 36000, reserved: 5000, admit: 32400, actual: 5000})
	if got := place(t, fleet, 4).Node; got != "sfu-b" {
		t.Fatalf("Episode of 4 went to %s, want sfu-b, the node under its measured line", got)
	}
	fleet, _ = placementFleet(t,
		testNode{id: "sfu-a", budget: 36000, reserved: 10000},
		testNode{id: "sfu-b", budget: 36000, reserved: 5000})
	if got := place(t, fleet, 4).Node; got != "sfu-a" {
		t.Fatalf("Episode of 4 went to %s, want the fuller sfu-a on charges alone", got)
	}
}

// Each node's budget comes from its own /readyz, so a smaller node first in order is skipped for a
// Episode only the larger node holds.
func TestPlacementReadsEachNodesOwnBudget(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "sfu-small", budget: 22000}, testNode{id: "sfu-large", budget: 36000})
	if got := place(t, fleet, 12).Node; got != "sfu-large" {
		t.Fatalf("Episode of 12 (29,400) went to %s, want sfu-large", got)
	}
	if got := place(t, fleet, 0).Node; got != "sfu-small" {
		t.Fatalf("unbooked Episode went to %s, want sfu-small, the node with the most room once sfu-large holds the 12", got)
	}
}

// A booked class packs onto the fullest node that holds it, but an unbooked class's size is a
// guess, so it goes to the standing node with the most room.
func TestAnUnbookedEpisodeGoesToTheStandingNodeWithTheMostRoom(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000, reserved: 24000}, testNode{id: "sfu-b", budget: 36000, reserved: 4000})
	if got := place(t, fleet, 0).Node; got != "sfu-b" {
		t.Fatalf("unbooked Episode went to %s, want sfu-b, the node with the most room", got)
	}
	if got := place(t, fleet, 3).Node; got != "sfu-a" {
		t.Fatalf("Episode of 3 went to %s, want sfu-a, the fullest node that holds it", got)
	}
}

// An unbooked class takes a window node only when no standing node holds it, so an idle window node
// still empties and drains while a standing node has room; among window nodes it takes the most room.
func TestAnUnbookedEpisodeTakesAWindowNodeOnlyWhenNoStandingNodeHoldsIt(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000, reserved: 20000}, testNode{id: "window-a", budget: 36000, window: true})
	if got := place(t, fleet, 0).Node; got != "sfu-a" {
		t.Fatalf("unbooked Episode went to %s, want the standing sfu-a over the idle window node", got)
	}
	full, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000, reserved: 32000},
		testNode{id: "window-a", budget: 36000, reserved: 20000, window: true}, testNode{id: "window-b", budget: 36000, reserved: 10000, window: true})
	if got := place(t, full, 0).Node; got != "window-b" {
		t.Fatalf("unbooked Episode went to %s, want window-b, the window node with the most room", got)
	}
}

// The 10 December evening peak: seven unbooked classes, 31 people, started together on two idle
// 36,000 packets/s standing nodes. Best fit put five on one node, whose people were refused for
// node_full while the other node carried two. Placed by most room, every join fits.
func TestTheEveningPeakSpreadsUnbookedClassesAcrossTheStandingNodes(t *testing.T) {
	classes := []int{6, 5, 5, 4, 4, 4, 3}
	refused := func(unbooked bool) (refusals int, reserved map[string]int) {
		fleet, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000}, testNode{id: "sfu-b", budget: 36000})
		nodes := make([]string, len(classes))
		fleet.mu.Lock()
		for i := range classes {
			// What Place does for an unbooked class, with the comparator under test.
			selection := fleet.selectPlacement(mediaplane.DefaultExpectedParticipants, unbooked, "", fleet.regionRanks(""))
			nodes[i] = selection.node.node
			first := selection.load.episode
			fleet.inflight[nodes[i]] = append(fleet.inflight[nodes[i]], &charge{at: time.Now(), packets: first, firstJoin: first, growth: selection.load.reservation(mediaplane.DefaultExpectedParticipants) - first})
		}
		fleet.mu.Unlock()
		// People arrive in turn across the classes; a node admits a join while its reservations fit its budget.
		counts := make([]int, len(classes))
		reservation := func(node string) (total int) {
			for i, count := range counts {
				if nodes[i] == node && count > 0 {
					total += sizes[count-1]
				}
			}
			return total
		}
		for round := range 6 {
			for i, size := range classes {
				if round >= size {
					continue
				}
				counts[i]++
				if reservation(nodes[i]) > 36000 {
					counts[i]--
					refusals++
				}
			}
		}
		return refusals, map[string]int{"sfu-a": reservation("sfu-a"), "sfu-b": reservation("sfu-b")}
	}
	before, packed := refused(false)
	if before == 0 {
		t.Fatalf("best fit refused no join (%v); the scenario no longer reproduces the evening peak", packed)
	}
	after, spread := refused(true)
	if after != 0 || spread["sfu-a"] == 0 || spread["sfu-b"] == 0 {
		t.Fatalf("most room refused %d joins with reservations %v, want none and both nodes carrying classes", after, spread)
	}
	t.Logf("best fit refused %d joins (reserved %v); most room refused %d (reserved %v)", before, packed, after, spread)
}

// On a tie a standing node wins, so window nodes empty first.
func TestStandingNodesWinTiesOverWindowNodes(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "window-a", budget: 36000, window: true}, testNode{id: "sfu-a", budget: 36000})
	if got := place(t, fleet, 4).Node; got != "sfu-a" {
		t.Fatalf("tie went to %s, want the standing sfu-a", got)
	}
}

// When nothing holds the expected size the Episode starts where its first join fits and the
// placement is marked short, which is what today's first-join placement did, so nothing new is
// refused.
func TestAnEpisodeNoNodeHoldsStartsShortWhereItsFirstJoinFits(t *testing.T) {
	fleet, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000, reserved: 30000}, testNode{id: "sfu-b", budget: 36000, reserved: 26000})
	placement := place(t, fleet, 8)
	if !placement.Short || placement.Node != "sfu-a" {
		t.Fatalf("Episode of 8 placed %+v, want short on sfu-a, the fullest node its first join fits", placement)
	}
	full, _ := placementFleet(t, testNode{id: "sfu-a", budget: 36000, reserved: 35000})
	if placement, room := full.Place(mediaplane.PlacementRequest{Expected: 8}); room || placement.Reason != mediaplane.PlacementOverflowNoRoom {
		t.Fatalf("a full node placed %+v (room %v), want overflow_no_room", placement, room)
	}
}

// A node whose host guard is closed takes no Episode, whatever room it has.
func TestAGuardedNodeTakesNoEpisode(t *testing.T) {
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

// A node whose table ends before the Episode's size refuses that Episode's later joins on mandatory
// media, so it is never a full fit for it, even with room to spare.
func TestANodeThatCannotAdmitTheEpisodeIsNotAFullFit(t *testing.T) {
	// A 22,000 node whose mandatory media rules out Episodes past 14 (a higher camera cost, say)
	// publishes a table that ends there.
	table := make([]int, 14)
	for i := range table {
		table[i] = min(sizes[i], 22000)
	}
	small := testNode{id: "sfu-a", budget: 22000, table: table}
	fleet, _ := placementFleet(t, small, testNode{id: "sfu-b", budget: 36000})
	if placement := place(t, fleet, 15); placement.Node != "sfu-b" || placement.Short {
		t.Fatalf("an Episode of 15 placed %+v, want a full fit on sfu-b", placement)
	}
	alone, _ := placementFleet(t, small)
	if placement := place(t, alone, 15); placement.Node != "sfu-a" || !placement.Short {
		t.Fatalf("an Episode of 15 on the small node alone placed %+v, want short", placement)
	}
}
