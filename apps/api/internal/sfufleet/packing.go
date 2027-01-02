package sfufleet

import (
	"slices"
	"time"
)

// ReserveStarts is how many unbooked classes the plan keeps room for beyond every known class: two
// starting together while a new window node boots. Each needs a node fragment that holds a class
// of DefaultExpectedParticipants, so room spread too thin across nodes does not count.
const ReserveStarts = 2

// defaultSizes is the episodePackets table a production SFU (one camera per Participant) publishes
// on the 36,000 packets/s window node size, for 1 to 16 Participants: what each class size is
// charged under measured admission, its mandatory media with one screen share. The plan prices classes with
// the nodes' own tables and falls back to this only while no node of the window size has answered.
var defaultSizes = []int{1500, 1500, 2400, 3400, 4500, 5700, 7000, 8400, 9900, 11500, 13200, 15000, 16900, 18900, 21000, 23200}

// Supply is one node as the planner sees it. A standing or serving window node comes from its last
// /readyz; a booting window node counts at the window node budget with nothing reserved. A node
// that is draining, has its host guard closed or did not answer takes no new class (Admitting is
// false), but one that answered still serves the classes bound to the boot it answered from.
type Supply struct {
	Boot NodeBoot
	// Region is where the node runs, empty when unknown: the home window region plans it.
	Region    string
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
	// Packed counts the classes packed: the booked classes of the overlap that needs most, pending
	// classes and classes whose node is lost. Growth is the packets/s live classes still grow by on
	// their own nodes.
	Packed int
	Growth int
	// Oversized counts packed classes larger than a window node admits. Each is planned at the
	// largest class a window node holds, the most of it any node can carry, so it never asks for a
	// node it could not use.
	Oversized int
}

// PlanPackets packs demand onto the fleet's live headroom, largest class first, pricing each class
// with the table of the node it lands on, and opens window nodes of nodeBudget for what does not
// fit and for the reserve. A live class grows on its own node; a class bound to a node that is
// silent or answered from another boot needs room anywhere. Booked classes are packed once per
// overlap within the lookahead, and the overlap that needs the most nodes is the plan.
func PlanPackets(demand Demand, supply []Supply, nodeBudget int, now time.Time, lookahead time.Duration) Plan {
	return planPackets(demand, supply, nodeBudget, now, lookahead, ReserveStarts)
}

// planPackets is PlanPackets keeping room for reserve unbooked classes beyond every known class.
func planPackets(demand Demand, supply []Supply, nodeBudget int, now time.Time, lookahead time.Duration, reserve int) Plan {
	fleet := packingFleet{window: windowTable(supply, nodeBudget), nodeBudget: nodeBudget, reserve: reserve}
	index := map[string]int{}
	for i, node := range supply {
		index[node.Boot.Node] = i
		room := packingNode{table: tableOf(node, fleet.window)}
		if node.Admitting {
			room.free = node.Budget - node.Reserved
		}
		fleet.nodes = append(fleet.nodes, room)
	}
	var plan Plan
	var classes []int
	for _, class := range demand.Live {
		expected := max(class.Expected, class.Participants)
		i, known := index[class.Boot.Node]
		// A node that answered from another boot lost the class. An empty incarnation is a window node
		// that has not answered since this controller started: it is not counted lost on that alone.
		if !known || !supply[i].Answered || supply[i].Boot.Incarnation != "" && supply[i].Boot.Incarnation != class.Boot.Incarnation {
			classes = append(classes, expected)
			continue
		}
		// A booked class's hold already reserves its full size until the hold ends, so this may count
		// up to two minutes of growth twice. Any other class holds only its first join, which counts
		// twice until somebody joins, for 30 s at most. A node can refuse a hold, and counting too
		// little would let the plan spend room the class will take.
		node := &fleet.nodes[i]
		if growth := max(0, node.cost(expected)-node.reserved(class.Participants)); supply[i].Admitting {
			node.free -= growth
			plan.Growth += growth
		}
	}
	classes = append(classes, expectedSizes(demand.Pending)...)
	sets := bookedSets(demand.Bookings, now, lookahead)
	if len(sets) == 0 {
		sets = [][]int{nil}
	}
	var worst packing
	for i, set := range sets {
		packed := fleet.pack(append(slices.Clone(classes), set...))
		if i == 0 || packed.newNodes > worst.newNodes || packed.newNodes == worst.newNodes && packed.shortfall > worst.shortfall {
			worst = packed
		}
	}
	plan.NewNodes, plan.Shortfall, plan.SpareStarts, plan.Packed, plan.Oversized = worst.newNodes, worst.shortfall, worst.spare, worst.classes, worst.oversized
	return plan
}

// expectedSizes is the expected size of each pending class.
func expectedSizes(pending []PendingClass) []int {
	sizes := make([]int, len(pending))
	for i, class := range pending {
		sizes[i] = class.Expected
	}
	return sizes
}

// packingNode is one node's room for new classes and the table that prices a class on it.
type packingNode struct {
	free  int
	table []int
}

// holds reports whether the node admits a class of that size; its table ends at the largest.
func (node packingNode) holds(participants int) bool { return participants <= len(node.table) }

// reserved is what a live class of that many Participants reserves now: nothing while it is empty.
func (node packingNode) reserved(participants int) int {
	if participants <= 0 {
		return 0
	}
	return node.cost(participants)
}

// cost is what a class of that size reserves on the node.
func (node packingNode) cost(participants int) int {
	return node.table[min(max(participants, 1), len(node.table))-1]
}

type packingFleet struct {
	nodes      []packingNode
	window     []int
	nodeBudget int
	reserve    int
}

type packing struct{ newNodes, shortfall, spare, classes, oversized int }

// pack places classes, largest first, on the first node that holds each at its own price, opening a
// window node when none does, then opens more until the fleet's reserve of unbooked classes fits.
func (fleet packingFleet) pack(classes []int) packing {
	nodes := slices.Clone(fleet.nodes)
	result := packing{classes: len(classes)}
	for i, class := range classes {
		if largest := len(fleet.window); class > largest {
			classes[i] = largest
			result.oversized++
		}
	}
	slices.SortFunc(classes, func(a, b int) int { return b - a })
	for _, class := range classes {
		fit := slices.IndexFunc(nodes, func(node packingNode) bool { return node.holds(class) && node.free >= node.cost(class) })
		if fit < 0 {
			result.newNodes++
			nodes = append(nodes, packingNode{free: fleet.nodeBudget, table: fleet.window})
			fit = len(nodes) - 1
		}
		if fit >= len(fleet.nodes) {
			result.shortfall += nodes[fit].cost(class)
		}
		nodes[fit].free -= nodes[fit].cost(class)
	}
	for _, node := range nodes {
		result.spare += max(0, node.free) / node.cost(DefaultExpectedParticipants)
	}
	opened := packingNode{free: fleet.nodeBudget, table: fleet.window}
	for ; result.spare < fleet.reserve; result.spare += max(1, opened.free/opened.cost(DefaultExpectedParticipants)) {
		result.newNodes++
	}
	return result
}

// tableOf is the node's own episodePackets table, or the window node table while it sent none.
func tableOf(node Supply, window []int) []int {
	if len(node.Sizes) > 0 {
		return node.Sizes
	}
	return window
}

// windowTable prices classes on window nodes not yet open: a window node's own table when one sent
// it, else the table of a node of the window node size (the same build), else defaultSizes. So the
// plan follows the fleet's live cost model rather than a copy of it.
func windowTable(supply []Supply, nodeBudget int) []int {
	for _, node := range supply {
		if node.Window && len(node.Sizes) > 0 {
			return node.Sizes
		}
	}
	for _, node := range supply {
		if node.Budget == nodeBudget && len(node.Sizes) > 0 {
			return node.Sizes
		}
	}
	return defaultSizes
}

// releasable is the serving window node, past its minimum uptime, that holds the least, when the
// fleet keeps the same plan without it: no new node and the reserve still met. It keeps serving its
// own classes while it drains, so only its room for new classes leaves the plan.
func releasable(demand Demand, supply []Supply, nodeBudget int, now time.Time, lookahead time.Duration, reserve int) string {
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
	if planPackets(demand, without, nodeBudget, now, lookahead, reserve).NewNodes > 0 {
		return ""
	}
	return supply[candidate].Boot.Node
}
