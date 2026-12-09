package sfufleet

import "time"

// Growth is the controller's last word on adding room, as the API reads it: CanGrow while a window node boots or
// the controller may create another, and NewestStart is when the newest booting node was created, zero when none is.
type Growth struct {
	CanGrow     bool
	NewestStart time.Time
}

// GrowthFreshness is how long the controller's last word on growth counts. A controller that has not passed in that
// long says nothing, so a call that finds no room is refused rather than told to wait for a node nobody creates.
const GrowthFreshness = 4 * ReconcileEvery

// canGrow says whether a class that finds no room now will get some soon: a window node is booting, or the controller
// may create one when the class's demand wakes it, because the fleet is under MaxNodes and the budget still covers
// another node's minimum time. A retiring controller never grows.
func (r *Reconciler) canGrow(state Snapshot, result Result) bool {
	if r.policy.Retire {
		return false
	}
	if result.Starting > 0 {
		return true
	}
	nodes := len(state.Nodes)
	return nodes < r.policy.Capacity.MaxNodes && state.NodeTime+minimumNodeTime*time.Duration(nodes+1) <= r.policy.MonthlyNodeTime
}
