package chalksfu

import "github.com/q9labs/chalk/apps/api/internal/mediaplane"

// PlaceNearer is the first device join of an Episode its Tenant's server placed provisionally at
// from (see mediaplane.PlacedAtFirstJoin). It picks the node Place would pick for the joining
// person's country and charges it the same way, but only when that node's region ranks strictly
// nearer the person than from's (see regionRanks). From already holds the class, and its own hold
// makes it look fuller than it is to selectPlacement, so a selection no nearer than from is never a
// reason to move: the class stays, nothing is charged and nearer is false. It stays, too, when the
// nearer region has room only for a first join (a short placement), when from is not a configured
// node, and in a fleet without regions, where every node ranks the same. Like Place, it does no I/O
// of its own.
func (f *Fleet) PlaceNearer(request mediaplane.PlacementRequest, from mediaplane.Allocation) (placement mediaplane.Placement, nearer bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rank := f.regionRanks(request.Country)
	selection := f.selectPlacement(request.ExpectedSize(), request.Expected == 0, rank)
	current := f.nodeLocked(from.Node)
	if selection.node == nil || selection.short || current == nil || rank(selection.node) >= rank(current) {
		return mediaplane.Placement{}, false
	}
	return f.commitPlacement(request, selection), true
}

// Region is where the node runs, empty for a window node, an unknown node, or when unknown.
func (f *Fleet) Region(node string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if adapter := f.nodeLocked(node); adapter != nil {
		return adapter.region
	}
	return ""
}
