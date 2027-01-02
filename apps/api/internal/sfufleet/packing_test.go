package sfufleet

import (
	"slices"
	"testing"
	"time"
)

var planNow = time.Unix(1_800_000_000, 0)

// nodeTable is the episodePackets table the test nodes publish: a 36,000 node's with two cameras per
// Participant, the configuration of 8 December. The planner reads each node's table, so these scenarios
// do not move when the SFU's cost model does.
var nodeTable = []int{3480, 3480, 7170, 11520, 11520, 11520, 20230, 24960, 30150, 35800, 36000, 36000, 36000, 36000, 36000, 36000}

// standingNode is a standing node that answered with that room; its classes started long ago.
func standingNode(node string, budget, reserved int) Supply {
	return Supply{Boot: NodeBoot{Node: node, Incarnation: "boot-1"}, Budget: budget, Reserved: reserved, Sizes: nodeTable, Admitting: true, Answered: true}
}

func windowNode(node string, reserved int, age time.Duration) Supply {
	supply := standingNode(node, 36000, reserved)
	supply.Window, supply.CreatedAt = true, planNow.Add(-age)
	return supply
}

func plan(demand Demand, supply ...Supply) Plan {
	return PlanPackets(demand, supply, 36000, planNow, Lookahead)
}

// On 8 Dec classes of 8, 6 and 3 (43,650 packets/s) were refused while the second standing node was capped as a
// standby. Two equal 36,000 nodes hold all three and still keep room for two unbooked starts.
func TestPlanHoldsTheEightDecemberIncidentOnTwoStandingNodes(t *testing.T) {
	got := plan(Demand{Pending: pending(8, 6, 3)}, standingNode("a", 36000, 0), standingNode("b", 36000, 0))
	if got != (Plan{SpareStarts: 2, Packed: 3}) {
		t.Fatalf("got %+v", got)
	}
}

// Each class is priced by the node it lands on. A 22,000 node caps every reservation at its budget, so its table
// prices a class of eight at 22,000 where a window node charges 24,960. With the standing nodes full, two classes of
// eight and two of four need four window nodes whichever standing node is listed first.
func TestPlanPricesEachClassOnTheNodeItLandsOn(t *testing.T) {
	small := standingNode("small", 22000, 22000)
	small.Sizes = make([]int, 14)
	for i := range small.Sizes {
		small.Sizes[i] = min(nodeTable[i], 22000)
	}
	large := standingNode("large", 36000, 36000)
	demand := Demand{Pending: pending(8, 8, 4, 4)}
	for _, supply := range [][]Supply{{small, large}, {large, small}} {
		if got := plan(demand, supply...); got.NewNodes != 4 {
			t.Fatalf("supply %s first: got %+v, want 4 new nodes", supply[0].Boot.Node, got)
		}
	}
	// A 22,000 node with room never takes a class of 15, which it would refuse on mandatory media, so the
	// class goes to a window node priced by the default table while no window-size node has answered.
	room := standingNode("small", 22000, 0)
	room.Sizes = small.Sizes
	if got := plan(Demand{Pending: pending(15)}, room); got.Shortfall != defaultSizes[14] {
		t.Fatalf("a class of 15: got %+v, want it on a window node", got)
	}
}

func TestPlanOpensAWindowNodeForRefusedDemand(t *testing.T) {
	full := []Supply{standingNode("a", 36000, 36000), standingNode("b", 36000, 36000)}
	if got := plan(Demand{Pending: pending(4)}, full...); got != (Plan{NewNodes: 1, Shortfall: 11520, SpareStarts: 2, Packed: 1}) {
		t.Fatalf("an unbooked class: got %+v", got)
	}
	// A class of ten leaves 200 packets/s on its new node, so the reserve needs a second.
	if got := plan(Demand{Pending: pending(10)}, full...); got != (Plan{NewNodes: 2, Shortfall: 35800, SpareStarts: 3, Packed: 1}) {
		t.Fatalf("a class of ten: got %+v", got)
	}
	// A booked class of two reserves its own size.
	if got := plan(Demand{Pending: pending(2)}, full...); got.Shortfall != 3480 {
		t.Fatalf("a class of two: got %+v", got)
	}
}

// A draining node or one with its host guard closed answers but takes no class, so its headroom is zero.
func TestPlanGivesANodeThatTakesNoClassNoRoom(t *testing.T) {
	guarded := standingNode("a", 36000, 0)
	guarded.Admitting = false
	demand := Demand{Pending: unbooked(3)}
	if got := plan(demand, standingNode("a", 36000, 0), standingNode("b", 36000, 0)); got.NewNodes != 0 {
		t.Fatalf("both nodes admit: got %+v", got)
	}
	if got := plan(demand, guarded, standingNode("b", 36000, 0)); got != (Plan{NewNodes: 1, SpareStarts: 3, Packed: 3}) {
		t.Fatalf("a is guarded: got %+v", got)
	}
}

// A live class of two placed for a booking of eight grows on its own node, not anywhere in the fleet.
func TestPlanGrowsALiveClassOnItsOwnNode(t *testing.T) {
	demand := Demand{Live: []LiveClass{{Boot: NodeBoot{Node: "a", Incarnation: "boot-1"}, Participants: 2, Expected: 8}}}
	got := plan(demand, standingNode("a", 36000, 3480), standingNode("b", 36000, 0))
	if got != (Plan{SpareStarts: 3, Growth: 21480}) {
		t.Fatalf("got %+v", got)
	}
	// With b full, a's 11,040 packets/s left after the growth hold no unbooked class.
	if got := plan(demand, standingNode("a", 36000, 3480), standingNode("b", 36000, 36000)); got.NewNodes != 1 {
		t.Fatalf("b is full: got %+v", got)
	}
	// A class that started short has no hold, so its growth counts from its first minute.
	demand.Live[0].StartedAt = planNow.Add(-30 * time.Second)
	if got := plan(demand, standingNode("a", 36000, 3480), standingNode("b", 36000, 0)); got.Growth != 21480 {
		t.Fatalf("a class placed 30 s ago: got %+v", got)
	}
}

func TestPlanFindsRoomForAClassWhoseNodeLostIt(t *testing.T) {
	class := LiveClass{Boot: NodeBoot{Node: "a", Incarnation: "boot-1"}, Participants: 8, Expected: 8}
	silent := standingNode("a", 0, 0)
	silent.Admitting, silent.Answered = false, false
	restarted := standingNode("a", 36000, 0)
	restarted.Boot.Incarnation = "boot-2"
	unprobed := windowNode("a", 0, time.Hour)
	unprobed.Boot.Incarnation, unprobed.Admitting = "", false
	for _, test := range []struct {
		name   string
		node   Supply
		packed int
	}{
		{"its node is silent", silent, 1},
		{"its node restarted", restarted, 1},
		{"its window node missed one probe", unprobed, 0},
		{"its node is still there", standingNode("a", 36000, 24960), 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			got := plan(Demand{Live: []LiveClass{class}}, test.node, standingNode("b", 36000, 0))
			if got.Packed != test.packed {
				t.Fatalf("packed %d classes, want %d: %+v", got.Packed, test.packed, got)
			}
		})
	}
	if got := plan(Demand{Live: []LiveClass{{Boot: NodeBoot{Node: "gone"}, Participants: 3}}}, standingNode("b", 36000, 0)); got.Packed != 1 {
		t.Fatalf("a class on a node no longer in the fleet: got %+v", got)
	}
}

// Classes are priced with the nodes' own tables, and a window node not yet open with the table of a node of the
// window node size, so the plan follows the fleet's live cost model. Only without such a node does it fall back to
// defaultSizes.
func TestPlanUsesTheNodesOwnTable(t *testing.T) {
	small := standingNode("a", 36000, 0)
	small.Sizes = []int{1000, 1000, 2000, 3000}
	// Eleven unbooked classes of 3,000 fill 33,000 and leave a single start, so one window node, priced like a, opens
	// and holds twelve more.
	if got := plan(Demand{Pending: unbooked(11)}, small); got != (Plan{NewNodes: 1, SpareStarts: 13, Packed: 11}) {
		t.Fatalf("got %+v", got)
	}
	other := standingNode("a", 33000, 0)
	other.Sizes = small.Sizes
	if got := plan(Demand{Pending: unbooked(11)}, other); got != (Plan{NewNodes: 1, SpareStarts: 36000 / defaultSizes[3], Packed: 11}) {
		t.Fatalf("no node of the window size: got %+v", got)
	}
}

func TestPlanPrewarmsBookedClassesInsideTheLookahead(t *testing.T) {
	bookings := make([]Booking, 20)
	for i := range bookings {
		bookings[i] = Booking{StartsAt: planNow.Add(20 * time.Minute), EndsAt: planNow.Add(260 * time.Minute), Participants: 3}
	}
	standing := []Supply{standingNode("a", 36000, 0), standingNode("b", 36000, 0)}
	// Twenty booked classes of three, each reserving 7,170: five on each standing node, ten on two window nodes, and a
	// third for the reserve.
	if got := PlanPackets(Demand{Bookings: bookings}, standing, 36000, planNow, 25*time.Minute); got != (Plan{NewNodes: 3, Shortfall: 71700, SpareStarts: 3, Packed: 20}) {
		t.Fatalf("inside the lookahead: got %+v", got)
	}
	if got := PlanPackets(Demand{Bookings: bookings}, standing, 36000, planNow, 15*time.Minute); got != (Plan{SpareStarts: 6}) {
		t.Fatalf("before the lookahead: got %+v", got)
	}
	if got := PlanPackets(Demand{Bookings: bookings}, standing, 36000, planNow.Add(260*time.Minute), 25*time.Minute); got != (Plan{SpareStarts: 6}) {
		t.Fatalf("after the expected end: got %+v", got)
	}
}

// API placement sizes a class booked for one or two at three, so the window opens room for three.
func TestPlanSizesASmallBookingForThree(t *testing.T) {
	for _, booked := range []int{1, 2} {
		got := bookedSets([]Booking{book(5, 30, booked), book(5, 30, 6)}, planNow, 25*time.Minute)
		last := got[len(got)-1]
		slices.Sort(last)
		if !slices.Equal(last, []int{MinimumBookedParticipants, 6}) {
			t.Fatalf("a booking of %d and one of 6 planned as %v, want [3 6]", booked, last)
		}
	}
}

func TestBookedSetsAreTheClassesRunningAtEachStart(t *testing.T) {
	covered := book(-5, 30, 16)
	covered.Covered = true
	bookings := []Booking{
		book(-15, 0, 16), // ended
		covered,          // already live
		book(-5, 11, 5),
		book(7, 11, 3),
		book(11, 19, 8),  // starts as the two above end, so it shares their room
		book(30, 70, 16), // beyond the lookahead
	}
	got := bookedSets(bookings, planNow, 25*time.Minute)
	want := [][]int{{5}, {5, 3}, {8}}
	if len(got) != len(want) {
		t.Fatalf("sets %v, want %v", got, want)
	}
	for i := range want {
		slices.Sort(got[i])
		slices.Sort(want[i])
		if !slices.Equal(got[i], want[i]) {
			t.Fatalf("sets %v, want %v", got, want)
		}
	}
}

// The overlap with the most packets is not always the one that needs the most nodes: four classes of four fit the
// standing room, but a later class of ten fits no standing node, so its window node opens ahead of it.
func TestPlanPrewarmsTheOverlapThatNeedsMostNodes(t *testing.T) {
	bookings := []Booking{book(5, 30, 4), book(5, 30, 4), book(5, 30, 4), book(5, 30, 4), book(35, 60, 10)}
	supply := []Supply{standingNode("a", 36000, 11520), standingNode("b", 36000, 11520), standingNode("c", 36000, 11520)}
	if got := PlanPackets(Demand{Bookings: bookings}, supply, 36000, planNow, time.Hour); got.NewNodes != 1 || got.Shortfall != 35800 {
		t.Fatalf("got %+v, want one window node for the class of ten", got)
	}
}

func book(start, end, participants int) Booking {
	return Booking{StartsAt: planNow.Add(time.Duration(start) * time.Minute), EndsAt: planNow.Add(time.Duration(end) * time.Minute), Participants: participants}
}

func TestReleasableWindowNode(t *testing.T) {
	standing := []Supply{standingNode("a", 36000, 0), standingNode("b", 36000, 0)}
	if got := releasable(Demand{}, append(standing, windowNode("w", 0, time.Hour)), 36000, planNow, Lookahead, ReserveStarts); got != "w" {
		t.Fatalf("an idle window node: got %q", got)
	}
	if got := releasable(Demand{}, append(standing, windowNode("w", 0, time.Minute)), 36000, planNow, Lookahead, ReserveStarts); got != "" {
		t.Fatalf("a node inside its minimum uptime: got %q", got)
	}
	// Six unbooked classes fill both standing nodes, so without w the reserve needs a node again.
	if got := releasable(Demand{Pending: unbooked(6)}, append(standing, windowNode("w", 0, time.Hour)), 36000, planNow, Lookahead, ReserveStarts); got != "" {
		t.Fatalf("a node the reserve needs: got %q", got)
	}
	if got := releasable(Demand{}, append(standing, windowNode("busy", 20000, time.Hour), windowNode("quiet", 3480, time.Hour)), 36000, planNow, Lookahead, ReserveStarts); got != "quiet" {
		t.Fatalf("two window nodes: got %q, want the one that holds least", got)
	}
}

// An empty live class reserves nothing yet, so all of its placed size is still growth.
func TestPlanGrowsAnEmptyClassByItsWholeSize(t *testing.T) {
	demand := Demand{Live: []LiveClass{{Boot: NodeBoot{Node: "a", Incarnation: "boot-1"}, Expected: 4}}}
	if got := plan(demand, standingNode("a", 36000, 0), standingNode("b", 36000, 0)); got.Growth != 11520 {
		t.Fatalf("got %+v, want growth 11,520", got)
	}
}

// Classes grow past a node's budget, so it can report more reserved than it has. It offers no room, its debt is not
// charged to another node, and a window node opens as soon as the rest of the fleet lacks the reserve.
func TestPlanReadsANodeChargedPastItsBudgetAsFull(t *testing.T) {
	over := standingNode("a", 36000, 54000)
	if got := plan(Demand{Pending: pending(4)}, over, standingNode("b", 36000, 0)); got != (Plan{SpareStarts: 2, Packed: 1}) {
		t.Fatalf("with an empty second node: %+v, want the class on it and its room for two more", got)
	}
	grown := LiveClass{Boot: over.Boot, Participants: 3, Expected: 4}
	if got := plan(Demand{Live: []LiveClass{grown}, Pending: pending(4)}, over); got.NewNodes != 1 || got.Shortfall != 11520 {
		t.Fatalf("with no other node: %+v, want one window node for the new class only", got)
	}
}
