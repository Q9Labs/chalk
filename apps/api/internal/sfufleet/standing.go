package sfufleet

import "context"

// NodeBoot names one boot of a node. A node that restarts keeps its name but loses its allocations, so a class bound
// to an earlier boot needs room elsewhere even while the node answers again.
type NodeBoot struct {
	Node        string
	Incarnation string
}

// StandingObserver reads the always-on nodes' /readyz each pass: their budgets, what they reserve, and whether they
// take new classes. A draining or host-guarded node supplies no room but still serves the classes bound to the boot it
// answered from; a silent node supplies nothing and its classes need room elsewhere.
type StandingObserver interface {
	StandingSupply(ctx context.Context) []Supply
}
