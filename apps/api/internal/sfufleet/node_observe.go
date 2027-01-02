package sfufleet

import (
	"context"
	"slices"
	"time"
)

// forgetGone drops what the controller remembers of nodes no longer in the journal.
func (r *Reconciler) forgetGone(nodes []Node) {
	gone := func(id string) bool {
		return !slices.ContainsFunc(nodes, func(node Node) bool { return node.ID == id })
	}
	for id := range r.answers {
		if gone(id) {
			delete(r.answers, id)
		}
	}
	for id := range r.overdue {
		if gone(id) {
			delete(r.overdue, id)
		}
	}
}

// observeServing probes a serving node and returns it as plan supply. refresh says the pass changed the journal
// (the node is gone, or a demand node drained) and must start over.
func (r *Reconciler) observeServing(ctx context.Context, node Node, now time.Time, window Supply, observed map[string]Health, result *Result) (Supply, bool, error) {
	health, found, err := r.observeNode(ctx, node, now)
	r.remember(node.ID, health, err, now)
	if err == nil && !found {
		// A confirmed absence needs no drain. Keep the existing Episode
		// binding intact so it can use the ordinary recovery path.
		return window, true, r.transition(ctx, node, Deleted)
	}
	// A standing node keeps serving until its replacement does (keepStanding); a demand node drains at once.
	if err == nil && health.Incompatible != "" && !node.Standing {
		return window, true, r.drain(ctx, node, health.Incompatible, health)
	}
	window.Boot.Incarnation, window.Answered = r.served(node.ID, now)
	if err != nil {
		return window, false, err
	}
	observed[node.ID] = health
	window.Boot.Incarnation, window.Budget, window.Reserved, window.Sizes = health.Incarnation, health.Budget, health.Reserved, health.Sizes
	window.Admitting = health.online()
	if health.online() {
		result.Online++
	}
	return window, false, nil
}
