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

// canGrow says whether a call that finds no room now will get some soon: a window node is booting, or the controller
// may create one when the call's demand wakes it, because the demand fleet is under MaxNodes and the budget still
// covers another node's minimum time. Standing nodes count toward neither, as in addCapacity, so the answer the API
// reads matches what the controller would do. A retiring controller never grows.
func (r *Reconciler) canGrow(state Snapshot, result Result) bool {
	if r.policy.Retire {
		return false
	}
	if result.Starting > 0 {
		return true
	}
	nodes := demandNodes(state.Nodes)
	return nodes < r.policy.Capacity.MaxNodes && r.budgetCovers(state, nodes)
}

// budgetCovers says whether the month's node time still covers one more demand node's minimum time beside the
// minimum of the nodes demand already runs. Standing nodes are outside the budget (state.NodeTime leaves them out too).
func (r *Reconciler) budgetCovers(state Snapshot, demandNodes int) bool {
	return state.NodeTime+minimumNodeTime*time.Duration(demandNodes+1) <= r.policy.MonthlyNodeTime
}
