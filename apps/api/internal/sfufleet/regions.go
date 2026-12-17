package sfufleet

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
)

// The window fleet runs in one or more regions (Policy.Regions), the first the home region. Each region plans on its
// own: its standing nodes' headroom and its window nodes are its supply, and its demand is the live classes on its
// nodes, the refused classes nearest it and the booked classes refused nearest it. Any other booking counts in the
// home region, since a booking names no caller, and so does a node or class in a region the controller does not open windows in, or in none, counts in the home region, so with one region
// the plan is exactly the single fleet plan.

// regionPlan is one region's share of a pass.
type regionPlan struct {
	region  string
	demand  Demand
	supply  []Supply
	reserve int
	plan    Plan
}

// windowRegions is the policy's regions, or the one unnamed home region when it names none.
func (r *Reconciler) windowRegions() []string {
	if len(r.policy.Regions) == 0 {
		return []string{""}
	}
	return r.policy.Regions
}

// regionIndex is the region's place in regions, or 0, the home region, when the controller opens no windows there.
func regionIndex(regions []string, region string) int {
	return max(0, slices.Index(regions, region))
}

// splitByRegion shares demand and supply among the regions. A live class counts in the region of the node it is
// bound to, and a class bound to a node the plan does not know (lost) in the home region, where it is packed again.
// Every region but home keeps a reserve of unbooked starts only while a standing node runs there: a region with no
// standing node opens windows for its own demand and holds none idle.
func splitByRegion(regions []string, demand Demand, supply []Supply) []regionPlan {
	plans := make([]regionPlan, len(regions))
	for i, region := range regions {
		plans[i].region = region
	}
	plans[0].reserve = ReserveStarts
	nodeRegion := make(map[string]int, len(supply))
	for _, node := range supply {
		index := regionIndex(regions, node.Region)
		nodeRegion[node.Boot.Node] = index
		plans[index].supply = append(plans[index].supply, node)
		if !node.Window {
			plans[index].reserve = ReserveStarts
		}
	}
	for _, class := range demand.Live {
		index := nodeRegion[class.Boot.Node]
		plans[index].demand.Live = append(plans[index].demand.Live, class)
	}
	for _, class := range demand.Pending {
		index := regionIndex(regions, class.Region)
		plans[index].demand.Pending = append(plans[index].demand.Pending, class)
	}
	for _, booking := range demand.Bookings {
		index := regionIndex(regions, booking.Region)
		plans[index].demand.Bookings = append(plans[index].demand.Bookings, booking)
	}
	return plans
}

// add sums a region's plan into the pass's. Release stays the first region's that has one.
func (plan *Plan) add(region Plan) {
	plan.NewNodes += region.NewNodes
	plan.Shortfall += region.Shortfall
	plan.SpareStarts += region.SpareStarts
	plan.Packed += region.Packed
	plan.Growth += region.Growth
	plan.Oversized += region.Oversized
	if plan.Release == "" {
		plan.Release = region.Release
	}
}

// regionSummary is each region's new nodes, as "sgp1=0 fra1=1", for the plan log; empty with one region.
func regionSummary(plans []regionPlan) string {
	if len(plans) < 2 {
		return ""
	}
	parts := make([]string, 0, len(plans))
	for _, plan := range plans {
		parts = append(parts, fmt.Sprintf("%s=%d", plan.region, plan.plan.NewNodes))
	}
	return strings.Join(parts, " ")
}

// journalRegion is the region a new node in regions[index] records. A controller with one region records none, so
// its nodes stay last-resort overflow to API placement exactly as before regions.
func journalRegion(regions []string, index int) string {
	if len(regions) < 2 {
		return ""
	}
	return regions[index]
}

// addCapacity opens each region's new nodes in that region: first by reopening its draining nodes, then by creating
// nodes, one region at a time in turn, so a burst in one region cannot take every slot under MaxNodes before the next
// region gets one. A region whose create fails stops for this pass rather than repeat a request the provider just
// refused; the other regions go on, counting a failed create as a node while its
// reservation holds a slot.
func (r *Reconciler) addCapacity(ctx context.Context, state Snapshot, regions []regionPlan, result *Result) error {
	var problems error
	names := r.windowRegions()
	needed := make([]int, len(regions))
	if !r.policy.Retire && !result.BudgetLimited {
		for i, region := range regions {
			needed[i] = region.plan.NewNodes
		}
	}
	for _, node := range state.Nodes {
		if node.Phase != Draining {
			continue
		}
		index := regionIndex(names, node.Region)
		reopened, err := r.advanceDrain(ctx, node, state.ObservedAt, needed[index] > 0)
		problems = errors.Join(problems, err)
		if reopened {
			needed[index]--
		}
	}
	// Create every node the plan is short in this pass, so a burst of Episodes boots its nodes together.
	nodes := len(state.Nodes)
	for creating := true; creating; {
		creating = false
		for i := range needed {
			if needed[i] <= 0 {
				continue
			}
			if nodes >= r.policy.Capacity.MaxNodes {
				return problems
			}
			result.BudgetLimited = state.NodeTime+minimumNodeTime*time.Duration(nodes+1) > r.policy.MonthlyNodeTime
			if result.BudgetLimited {
				return problems
			}
			if held, err := r.create(ctx, journalRegion(names, i)); err != nil {
				// A create whose outcome is unknown keeps its reservation and may be running, so it counts against the
				// cap and the budget for the regions that follow; one the provider refused frees its slot.
				problems = errors.Join(problems, err)
				needed[i] = 0
				if held {
					nodes++
				}
				continue
			}
			needed[i]--
			nodes++
			result.Starting++
			creating = true
		}
	}
	return problems
}

// distinctRegions reports whether every region is named once.
func distinctRegions(regions []string) bool {
	for i, region := range regions {
		if region == "" || slices.Contains(regions[:i], region) {
			return false
		}
	}
	return true
}
