package chalksfu

import "github.com/q9labs/chalk/apps/api/internal/mediaplane"

// PlaceNearer is the first device join of an Episode its Tenant's server placed provisionally at
// from (see mediaplane.PlacedAtFirstJoin). It picks the node Place would pick for the joining
// person's country and charges it the same way, but only when that node runs in another region
// than from: moving within a region gains no round trip and costs the Episode a retire, so then it
// charges nothing and nearer is false. It stays, too, when the nearer region has room only for a
// first join (a short placement), since from already holds the whole class, and a fleet without
// regions never moves. Like Place, it does no I/O of its own.
func (f *Fleet) PlaceNearer(request mediaplane.PlacementRequest, from mediaplane.Allocation) (placement mediaplane.Placement, nearer bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	selection := f.selectPlacement(request.ExpectedSize(), request.Expected == 0, f.regionRanks(request.Country))
	if selection.node == nil || selection.short || selection.node.node == from.Node || selection.node.region == "" {
		return mediaplane.Placement{}, false
	}
	if current := f.nodeLocked(from.Node); current != nil && current.region == selection.node.region {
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
