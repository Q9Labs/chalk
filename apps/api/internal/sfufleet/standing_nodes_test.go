package sfufleet

import (
	"slices"
	"strings"
	"testing"
	"time"
)

func TestStandingNodeStartsInEachRegionAndStaysWithoutDemand(t *testing.T) {
	f := newStandingFleet(t, "sgp1", "fra1")
	f.pass()
	if !slices.Equal(f.creates, []string{"sgp1", "fra1"}) {
		t.Fatalf("created in %v, want sgp1 then fra1", f.creates)
	}
	for _, region := range []string{"sgp1", "fra1"} {
		if nodes := f.standing(region); len(nodes) != 1 || nodes[0].Phase != Starting {
			t.Fatalf("%s: %+v, want one starting standing node", region, nodes)
		}
	}
	f.pass()
	if len(f.creates) != 2 {
		t.Fatalf("a booting standing node got a second create: %v", f.creates)
	}
	f.boot(current("boot-1"))
	f.pass()
	f.r.calmSince = f.state.ObservedAt.Add(-calmHold)
	for range 3 {
		f.pass()
	}
	// No demand at all, and neither node is released for it: they are standing.
	for _, region := range []string{"sgp1", "fra1"} {
		if nodes := f.standing(region); len(nodes) != 1 || nodes[0].Phase != Serving {
			t.Fatalf("%s: %+v, want one serving standing node with no demand", region, nodes)
		}
	}
}

// A new build: the old node keeps taking new Episodes until its replacement serves, then drains while its live
// Episode and its capture lease finish, and is deleted only when it holds none.
func TestStandingNodeIsReplacedBlueGreenAndDrainsNaturally(t *testing.T) {
	f := newStandingFleet(t, "fra1")
	old := f.serving("fra1", time.Hour, Health{Incarnation: "old-boot", Incompatible: DrainRevision, Allocations: 2, Budget: 36000})
	f.bound[old.ID] = true

	f.pass()
	if !slices.Equal(f.creates, []string{"fra1"}) {
		t.Fatalf("created in %v, want one replacement in fra1", f.creates)
	}
	for range 3 {
		f.pass()
	}
	if node := f.node(old.ID); node.Phase != Serving || f.health[old.Address].Draining {
		t.Fatalf("the old node drained before its replacement served: %+v", node)
	}

	f.boot(current("new-boot"))
	f.pass() // the replacement answers and serves
	f.pass() // the old node drains, in the journal only: its live Episode keeps media admission
	if node := f.node(old.ID); node.Phase != Draining {
		t.Fatalf("old node %s, want draining once its replacement serves", node.Phase)
	}
	if f.health[old.Address].Draining {
		t.Fatal("the drain closed media admission to the old node's live Episode")
	}
	if !strings.Contains(f.logs.String(), "reason=replaced") {
		t.Fatalf("drain log does not say replaced:\n%s", f.logs.String())
	}

	// The Episode ends, but its capture still holds a lease: the store reports the node bound until it lapses.
	f.health[old.Address].Allocations = 0
	for range 4 {
		f.pass()
	}
	if node := f.node(old.ID); node.Phase != Draining || len(f.removed) != 0 {
		t.Fatalf("old node %s removed=%v while still bound", node.Phase, f.removed)
	}
	f.bound[old.ID] = false
	for range 4 {
		f.pass()
	}
	if node := f.node(old.ID); node.Phase != Deleted || !slices.Equal(f.removed, []int64{old.ProviderID}) {
		t.Fatalf("old node %s removed=%v, want its Droplet deleted", node.Phase, f.removed)
	}
	if nodes := f.standing("fra1"); len(nodes) != 1 || nodes[0].Phase != Serving || len(f.creates) != 1 {
		t.Fatalf("fra1 %+v after %d creates, want the replacement alone serving", nodes, len(f.creates))
	}
}

// A replacement that serves and then closes its host guard is not a region's cutover: the old node keeps taking new
// Episodes, nothing new starts, and the cutover happens once the replacement admits again.
func TestStandingReplacementThatStopsAdmittingLeavesTheOldNodeServing(t *testing.T) {
	f := newStandingFleet(t, "fra1")
	old := f.serving("fra1", time.Hour, Health{Incarnation: "old-boot", Incompatible: DrainRevision, Admission: true, Budget: 36000})
	f.pass()
	f.boot(current("new-boot"))
	f.pass() // the replacement answers with admission open and serves
	var replacement Node
	for _, node := range f.standing("fra1") {
		if node.ID != old.ID {
			replacement = node
		}
	}
	if replacement.Phase != Serving {
		t.Fatalf("replacement %+v, want serving", replacement)
	}
	f.health[replacement.Address].Admission = false // CPU steal closes its host guard
	for range 3 {
		f.pass()
	}
	if node := f.node(old.ID); node.Phase != Serving || f.health[old.Address].Draining || len(f.creates) != 1 {
		t.Fatalf("old node %s after %d creates while the replacement does not admit, want it serving alone", node.Phase, len(f.creates))
	}
	f.health[replacement.Address].Admission = true
	f.pass()
	if node := f.node(old.ID); node.Phase != Draining {
		t.Fatalf("old node %s, want draining once the replacement admits again", node.Phase)
	}
}

// A replacement that never answers is deleted at the boot timeout; the old node serves throughout and the next pass
// tries again.
func TestStandingReplacementThatNeverBootsLeavesTheOldNodeServing(t *testing.T) {
	f := newStandingFleet(t, "sgp1")
	old := f.serving("sgp1", time.Hour, Health{Incarnation: "old-boot", Incompatible: DrainRevision, Budget: 36000})
	f.pass()
	f.boot(Health{}) // the Droplet is up but its SFU never answers
	f.state.ObservedAt = f.state.ObservedAt.Add(bootstrapLimit)
	f.pass() // boot timeout: the replacement is deleting
	f.pass() // and deleted
	if node := f.node(old.ID); node.Phase != Serving || f.health[old.Address].Draining {
		t.Fatalf("old node %+v after its replacement failed, want it serving", node)
	}
	if len(f.removed) != 1 || f.removed[0] == old.ProviderID {
		t.Fatalf("removed %v, want only the failed replacement", f.removed)
	}
	f.pass()
	if len(f.creates) != 2 {
		t.Fatalf("creates %v, want a second replacement after the first failed", f.creates)
	}
	if !strings.Contains(f.logs.String(), "sfu_window.boot_timeout") {
		t.Fatal("a failed replacement was not reported")
	}
}

// A node about to outlive its capture identity is replaced the same way, before it drains.
func TestStandingNodePastItsAgeIsReplacedBeforeItDrains(t *testing.T) {
	f := newStandingFleet(t, "sgp1")
	old := f.serving("sgp1", MaxWindowNodeAge, current("old-boot"))
	f.pass()
	if len(f.creates) != 1 || f.node(old.ID).Phase != Serving {
		t.Fatalf("creates=%v old=%+v, want a replacement while the old node serves", f.creates, f.node(old.ID))
	}
	f.boot(current("new-boot"))
	f.pass()
	f.pass()
	if f.node(old.ID).Phase != Draining {
		t.Fatalf("old node %s, want draining after its replacement served", f.node(old.ID).Phase)
	}
}

func TestStandingNodeThatStopsAnsweringIsReplacedAndDrainedOnceAnotherServes(t *testing.T) {
	f := newStandingFleet(t, "sgp1")
	lost := f.serving("sgp1", time.Hour, current("boot-1"))
	f.pass()
	f.health[lost.Address].Incarnation = "" // probes start failing
	f.pass()
	if slices.Contains(f.creates, "sgp1") {
		t.Fatalf("one missed probe started a replacement: %q", f.creates)
	}
	f.state.ObservedAt = f.state.ObservedAt.Add(lostAfter)
	f.pass()
	if !slices.Contains(f.creates, "sgp1") {
		t.Fatalf("creates %q, want a replacement for a lost node", f.creates)
	}
	f.boot(current("boot-2"))
	f.pass()
	f.pass()
	if node := f.node(lost.ID); node.Phase != Draining || !strings.Contains(f.logs.String(), "reason=lost") {
		t.Fatalf("lost node %s, want draining for reason lost", node.Phase)
	}
}

func TestStandingNodesDrainWhenTheirRegionLeavesThePolicyAndRetiringCreatesNone(t *testing.T) {
	f := newStandingFleet(t, "sgp1")
	gone := f.serving("blr1", time.Hour, current("boot-1"))
	f.r.policy.Retire = true
	f.pass()
	if len(f.creates) != 0 {
		t.Fatalf("a retiring controller created %v", f.creates)
	}
	if node := f.node(gone.ID); node.Phase != Draining {
		t.Fatalf("a node in a region out of the policy is %s, want draining", node.Phase)
	}
}

// Demand nodes keep their own cap and are released as before; a standing node is neither released nor counted.
func TestStandingNodesNeitherTakeTheDemandCapNorGetReleased(t *testing.T) {
	f := newStandingFleet(t, "sgp1")
	f.r.policy.Capacity.MaxNodes = 1
	standing := f.serving("sgp1", time.Hour, Health{Incarnation: "boot-1", Admission: true, Budget: 36000, Reserved: 36000})
	f.state.Demand.Pending = unbooked(3)
	f.pass()
	if !slices.Equal(f.creates, []string{""}) {
		t.Fatalf("created in %v, want one demand node in the controller's region", f.creates)
	}
	f.state.Demand.Pending = nil
	f.boot(current("window-boot"))
	f.state.ObservedAt = f.state.ObservedAt.Add(minimumUptime)
	f.pass()
	f.r.calmSince = f.state.ObservedAt.Add(-calmHold)
	f.pass()
	if node := f.node(standing.ID); node.Phase != Serving {
		t.Fatalf("the standing node was released: %s", node.Phase)
	}
}

// The growth the API reads counts only demand nodes against MaxNodes and the budget, as addCapacity does: standing
// nodes that would push the whole fleet over either must not turn a call that could wait for a new node into a refusal.
func TestStandingNodesDoNotStopTheFleetFromGrowing(t *testing.T) {
	f := newStandingFleet(t, "sgp1", "fra1")
	state := Snapshot{ObservedAt: f.state.ObservedAt, Nodes: []Node{
		{ID: "s1", Phase: Serving, Standing: true, Region: "sgp1"}, {ID: "s2", Phase: Serving, Standing: true, Region: "fra1"},
		{ID: "s3", Phase: Draining, Standing: true, Region: "fra1"}, {ID: "d1", Phase: Serving},
	}}
	f.r.policy.Capacity.MaxNodes = 2
	state.NodeTime = f.r.policy.MonthlyNodeTime - 2*minimumNodeTime // room for exactly one more demand node
	if !f.r.canGrow(state, Result{}) {
		t.Fatal("canGrow refused a second demand node that fits the cap and the budget")
	}
	state.NodeTime += time.Minute
	if f.r.canGrow(state, Result{}) {
		t.Fatal("canGrow allowed a demand node past the budget")
	}
	state.NodeTime -= time.Minute
	state.Nodes = append(state.Nodes, Node{ID: "d2", Phase: Serving})
	if f.r.canGrow(state, Result{}) {
		t.Fatal("canGrow allowed a demand node past MaxNodes")
	}
}

func TestOverdueNodeIsReportedHourly(t *testing.T) {
	f := newStandingFleet(t, "sgp1")
	f.serving("sgp1", maxNodeLife, current("boot-1"))
	f.pass()
	f.pass()
	if count := strings.Count(f.logs.String(), "sfu_window.overdue"); count != 1 {
		t.Fatalf("overdue reported %d times in two passes, want once", count)
	}
	f.state.ObservedAt = f.state.ObservedAt.Add(time.Hour)
	f.pass()
	if count := strings.Count(f.logs.String(), "sfu_window.overdue"); count != 2 {
		t.Fatalf("overdue reported %d times after an hour, want twice", count)
	}
}

func TestStandingRegionsMustBeDistinctSlugs(t *testing.T) {
	for _, regions := range [][]string{{"SGP1"}, {"sgp1", "sgp1"}, {""}, {"sgp1;"}} {
		if validStandingRegions(regions) {
			t.Errorf("accepted %q", regions)
		}
	}
	if !validStandingRegions([]string{"sgp1", "fra1"}) || !validStandingRegions(nil) {
		t.Error("rejected valid regions")
	}
}
