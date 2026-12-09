package sfufleet

import (
	"slices"
	"time"
)

// ReserveStarts is how many unbooked classes the plan keeps room for beyond every known class: two
// starting together while a new window node boots. Each needs a node fragment that holds a class
// of DefaultExpectedParticipants, so room spread too thin across nodes does not count.
const ReserveStarts = 2

// defaultSizes is the SFU's default episodePackets table (1 to 16 Participants). The plan uses a
// node's own table and falls back to this only while no node has answered with one.
var defaultSizes = []int{3480, 3480, 7170, 11520, 11520, 11520, 20230, 24960, 30150, 35800, 36000, 36000, 36000, 36000, 36000, 36000}

// Supply is one node as the planner sees it. A standing or serving window node comes from its last
// /readyz; a booting window node counts at the window node budget with nothing reserved. A node
// that is draining, has its host guard closed or did not answer takes no new class (Admitting is
// false), but one that answered still serves the classes bound to the boot it answered from.
type Supply struct {
	Boot      NodeBoot
	Window    bool
	Budget    int
	Reserved  int
	Sizes     []int // the node's episodePackets table
	Admitting bool
	Answered  bool
	CreatedAt time.Time // window nodes: when the node was created
}

// Plan is one packing of demand onto the fleet.
type Plan struct {
	// NewNodes is how many window nodes to open now: what the known classes overflow onto, then
	// more until ReserveStarts unbooked classes fit too.
	NewNodes int
	// Shortfall is the packets/s of known classes no current node holds.
	Shortfall int
	// SpareStarts is how many unbooked classes fit after packing, new nodes included.
	SpareStarts int
	// Release is a serving window node the fleet holds the same plan without, so it may drain; empty
	// when none.
	Release string
	// Packed counts the classes packed: the peak set of bookings, pending classes and classes whose
	// node is lost. Growth is the packets/s live classes still grow by on their own nodes.
	Packed int
	Growth int
}

// PlanPackets packs demand onto the fleet's live headroom, largest class first, and opens window
// nodes of nodeBudget for what does not fit and for the reserve. A live class grows on its own
// node; a class bound to a node that is silent or answered from another boot needs room anywhere.
func PlanPackets(demand Demand, supply []Supply, nodeBudget int, now time.Time, lookahead time.Duration) Plan {
	sizes := tableOf(supply)
	reservation := func(participants int) int {
		return sizes[min(max(participants, 1), len(sizes))-1]
	}
	free := make([]int, len(supply))
	index := map[string]int{}
	for i, node := range supply {
		index[node.Boot.Node] = i
		if node.Admitting {
			free[i] = node.Budget - node.Reserved
		}
	}
	var plan Plan
	var classes []int
	for _, class := range demand.Live {
		expected := max(class.Expected, class.Participants)
		i, known := index[class.Boot.Node]
		// A node that answered from another boot lost the class. An empty incarnation is a window node
		// that missed this pass's probe: it is not counted lost on one probe.
		if !known || !supply[i].Answered || supply[i].Boot.Incarnation != "" && supply[i].Boot.Incarnation != class.Boot.Incarnation {
			classes = append(classes, reservation(expected))
			continue
		}
		if growth := max(0, reservation(expected)-reservation(class.Participants)); supply[i].Admitting {
			free[i] -= growth
			plan.Growth += growth
		}
	}
	for _, expected := range demand.Pending {
		classes = append(classes, reservation(max(expected, DefaultExpectedParticipants)))
	}
	for _, expected := range peakBooked(demand.Bookings, now, lookahead, reservation) {
		classes = append(classes, reservation(expected))
	}
	plan.Packed = len(classes)
	slices.SortFunc(classes, func(a, b int) int { return b - a })
	for _, class := range classes {
		fit := slices.IndexFunc(free, func(room int) bool { return room >= class })
		if fit < 0 {
			plan.NewNodes++
			free = append(free, nodeBudget)
			fit = len(free) - 1
		}
		if fit >= len(supply) {
			plan.Shortfall += class
		}
		free[fit] -= class
	}
	unbooked := reservation(DefaultExpectedParticipants)
	for plan.SpareStarts = spareStarts(free, unbooked); plan.SpareStarts < ReserveStarts; plan.SpareStarts += max(1, nodeBudget/unbooked) {
		plan.NewNodes++
	}
	return plan
}

// spareStarts counts how many classes of the given reservation fit in the free fragments.
func spareStarts(free []int, class int) int {
	starts := 0
	for _, room := range free {
		starts += max(0, room) / class
	}
	return starts
}

// tableOf is the episodePackets table of the first node that sent one.
func tableOf(supply []Supply) []int {
	for _, node := range supply {
		if len(node.Sizes) > 0 {
			return node.Sizes
		}
	}
	return defaultSizes
}

// releasable is the serving window node, past its minimum uptime, that holds the least, when the
// fleet keeps the same plan without it: no new node and the reserve still met. It keeps serving its
// own classes while it drains, so only its room for new classes leaves the plan.
func releasable(demand Demand, supply []Supply, nodeBudget int, now time.Time, lookahead time.Duration) string {
	candidate := -1
	for i, node := range supply {
		if node.Window && node.Admitting && node.Answered && now.Sub(node.CreatedAt) >= minimumUptime &&
			(candidate < 0 || node.Reserved < supply[candidate].Reserved) {
			candidate = i
		}
	}
	if candidate < 0 {
		return ""
	}
	without := slices.Clone(supply)
	without[candidate].Admitting = false
	if PlanPackets(demand, without, nodeBudget, now, lookahead).NewNodes > 0 {
		return ""
	}
	return supply[candidate].Boot.Node
}
