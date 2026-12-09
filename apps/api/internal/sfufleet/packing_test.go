package sfufleet

import (
	"testing"
	"time"
)

var planNow = time.Unix(1_800_000_000, 0)

func standingNode(node string, budget, reserved int) Supply {
	return Supply{Boot: NodeBoot{Node: node, Incarnation: "boot-1"}, Budget: budget, Reserved: reserved, Admitting: true, Answered: true}
}

func windowNode(node string, reserved int, age time.Duration) Supply {
	supply := standingNode(node, 36000, reserved)
	supply.Window, supply.CreatedAt = true, planNow.Add(-age)
	return supply
}

func plan(demand Demand, supply ...Supply) Plan {
	return PlanPackets(demand, supply, 36000, planNow, Lookahead)
}

// On 8 Dec classes of 8, 6 and 3 were refused while the second standing node was capped as a standby. Two equal
// 36,000 nodes hold all three (the class of three reserves as an unbooked class, so 48,000 packets/s); what is left
// holds one more unbooked start, so the reserve opens one window node rather than a class going without room.
func TestPlanHoldsTheEightDecemberIncidentOnTwoStandingNodes(t *testing.T) {
	got := plan(Demand{Pending: []int{8, 6, 3}}, standingNode("a", 36000, 0), standingNode("b", 36000, 0))
	if got != (Plan{NewNodes: 1, SpareStarts: 4, Packed: 3}) {
		t.Fatalf("got %+v", got)
	}
}

// A 22,000 node next to a 36,000 one holds the class of eight on the larger node and one class of 11,520 on the
// smaller; the third goes to a window node, which still has room for two unbooked starts.
func TestPlanPacksOntoNodesOfDifferentSizes(t *testing.T) {
	got := plan(Demand{Pending: []int{8, 6, 3}}, standingNode("a", 36000, 0), standingNode("b", 22000, 0))
	if got != (Plan{NewNodes: 1, Shortfall: 11520, SpareStarts: 2, Packed: 3}) {
		t.Fatalf("got %+v", got)
	}
}

func TestPlanOpensAWindowNodeForRefusedDemand(t *testing.T) {
	full := []Supply{standingNode("a", 36000, 36000), standingNode("b", 36000, 36000)}
	if got := plan(Demand{Pending: []int{4}}, full...); got != (Plan{NewNodes: 1, Shortfall: 11520, SpareStarts: 2, Packed: 1}) {
		t.Fatalf("an unbooked class: got %+v", got)
	}
	// A class of ten leaves 200 packets/s on its new node, so the reserve needs a second.
	if got := plan(Demand{Pending: []int{10}}, full...); got != (Plan{NewNodes: 2, Shortfall: 35800, SpareStarts: 3, Packed: 1}) {
		t.Fatalf("a class of ten: got %+v", got)
	}
	// A class the API sized below the default still reserves as an unbooked class.
	if got := plan(Demand{Pending: []int{2}}, full...); got.Shortfall != 11520 {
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

func TestPlanUsesTheNodesOwnTable(t *testing.T) {
	small := standingNode("a", 36000, 0)
	small.Sizes = []int{1000, 1000, 2000, 3000}
	// Eleven unbooked classes of 3,000 fill 33,000 and leave a single start, so one window node opens.
	if got := plan(Demand{Pending: unbooked(11)}, small); got != (Plan{NewNodes: 1, SpareStarts: 13, Packed: 11}) {
		t.Fatalf("got %+v", got)
	}
}

func TestPlanPrewarmsBookedClassesInsideTheLookahead(t *testing.T) {
	bookings := make([]Booking, 20)
	for i := range bookings {
		bookings[i] = Booking{StartsAt: planNow.Add(20 * time.Minute), EndsAt: planNow.Add(260 * time.Minute), Participants: 3}
	}
	standing := []Supply{standingNode("a", 36000, 0), standingNode("b", 36000, 0)}
	// Twenty booked classes of three, each reserving 11,520: three on each standing node, fourteen on five window nodes,
	// and a sixth for the reserve since the fifth keeps room for one start.
	if got := PlanPackets(Demand{Bookings: bookings}, standing, 36000, planNow, 25*time.Minute); got != (Plan{NewNodes: 6, Shortfall: 161280, SpareStarts: 4, Packed: 20}) {
		t.Fatalf("inside the lookahead: got %+v", got)
	}
	if got := PlanPackets(Demand{Bookings: bookings}, standing, 36000, planNow, 15*time.Minute); got != (Plan{SpareStarts: 6}) {
		t.Fatalf("before the lookahead: got %+v", got)
	}
	if got := PlanPackets(Demand{Bookings: bookings}, standing, 36000, planNow.Add(260*time.Minute), 25*time.Minute); got != (Plan{SpareStarts: 6}) {
		t.Fatalf("after the expected end: got %+v", got)
	}
}

func TestPeakBookedTakesTheLargestOverlapNotTheSum(t *testing.T) {
	book := func(start, end, participants int) Booking {
		return Booking{StartsAt: planNow.Add(time.Duration(start) * time.Minute), EndsAt: planNow.Add(time.Duration(end) * time.Minute), Participants: participants}
	}
	reservation := func(participants int) int { return defaultSizes[min(participants, len(defaultSizes))-1] }
	covered := book(-5, 30, 16)
	covered.Covered = true
	bookings := []Booking{
		book(-15, 0, 16), // ended
		covered,          // already live
		book(-5, 11, 5),
		book(7, 11, 3),
		book(11, 19, 8),  // starts as the two above end
		book(30, 70, 16), // beyond the lookahead
	}
	got := peakBooked(bookings, planNow, 25*time.Minute, reservation)
	if len(got) != 1 || got[0] != 8 {
		t.Fatalf("peak %v, want the class of eight alone (24,960 beats 11,520 + 7,170)", got)
	}
}

func TestReleasableWindowNode(t *testing.T) {
	standing := []Supply{standingNode("a", 36000, 0), standingNode("b", 36000, 0)}
	if got := releasable(Demand{}, append(standing, windowNode("w", 0, time.Hour)), 36000, planNow, Lookahead); got != "w" {
		t.Fatalf("an idle window node: got %q", got)
	}
	if got := releasable(Demand{}, append(standing, windowNode("w", 0, time.Minute)), 36000, planNow, Lookahead); got != "" {
		t.Fatalf("a node inside its minimum uptime: got %q", got)
	}
	// Six unbooked classes fill both standing nodes, so without w the reserve needs a node again.
	if got := releasable(Demand{Pending: unbooked(6)}, append(standing, windowNode("w", 0, time.Hour)), 36000, planNow, Lookahead); got != "" {
		t.Fatalf("a node the reserve needs: got %q", got)
	}
	if got := releasable(Demand{}, append(standing, windowNode("busy", 20000, time.Hour), windowNode("quiet", 3480, time.Hour)), 36000, planNow, Lookahead); got != "quiet" {
		t.Fatalf("two window nodes: got %q, want the one that holds least", got)
	}
}
