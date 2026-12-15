package sfufleet

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/netip"
	"slices"
	"strings"
	"testing"
	"time"
)

// standingFleet is a journal, a provider and the nodes' /readyz, each node answering for itself, so a test can run a
// standing node and its replacement side by side.
type standingFleet struct {
	t        *testing.T
	r        *Reconciler
	state    Snapshot
	health   map[netip.Addr]*Health
	bound    map[string]bool
	creates  []string // the region of each create
	droplets map[int64]Droplet
	nextID   int64
	nextIP   netip.Addr
	removed  []int64
	logs     bytes.Buffer
	err      error // the last pass's
}

func newStandingFleet(t *testing.T, regions ...string) *standingFleet {
	t.Helper()
	f := &standingFleet{t: t, state: Snapshot{ObservedAt: time.Now()}, health: map[netip.Addr]*Health{}, bound: map[string]bool{},
		droplets: map[int64]Droplet{}, nextID: 100, nextIP: netip.MustParseAddr("192.0.2.10")}
	var err error
	f.r, err = NewReconciler(Policy{
		Application: "test", Capacity: Capacity{MaxNodes: 6, NodeBudget: 36000}, MonthlyNodeTime: 900 * time.Hour,
		Standing: standingStub{}, StandingRegions: regions,
	}, f, standingProvider{f}, f)
	if err != nil {
		t.Fatal(err)
	}
	f.r.log = slog.New(slog.NewTextHandler(&f.logs, nil))
	return f
}

// pass runs one reconcile pass ReconcileEvery after the last.
func (f *standingFleet) pass() {
	f.t.Helper()
	f.state.ObservedAt = f.state.ObservedAt.Add(ReconcileEvery)
	_, f.err = f.r.Reconcile(f.t.Context())
}

// serving puts a standing node in region that already serves, with the given health.
func (f *standingFleet) serving(region string, age time.Duration, health Health) Node {
	f.nextID++
	address := f.nextIP
	f.nextIP = f.nextIP.Next()
	node := Node{ID: "window-sfu-" + region + "-" + address.String(), ProviderID: f.nextID, Address: address, Phase: Serving,
		CreatedAt: f.state.ObservedAt.Add(-age), Region: region, Standing: true}
	f.droplets[node.ProviderID] = Droplet{ID: node.ProviderID, Address: address, Active: true}
	f.health[address] = &health
	f.state.Nodes = append(f.state.Nodes, node)
	return node
}

// boot makes the Droplet of every starting node active and its SFU answer with health.
func (f *standingFleet) boot(health Health) {
	for id, droplet := range f.droplets {
		if droplet.Address.IsValid() {
			continue
		}
		droplet.Address, droplet.Active = f.nextIP, true
		f.nextIP = f.nextIP.Next()
		f.droplets[id] = droplet
		answer := health
		f.health[droplet.Address] = &answer
	}
}

func (f *standingFleet) node(id string) Node {
	f.t.Helper()
	index := slices.IndexFunc(f.state.Nodes, func(node Node) bool { return node.ID == id })
	if index < 0 {
		f.t.Fatalf("no node %s in %+v", id, f.state.Nodes)
	}
	return f.state.Nodes[index]
}

// standing lists the region's standing nodes that are not deleted, oldest first.
func (f *standingFleet) standing(region string) []Node {
	return slices.DeleteFunc(slices.Clone(f.state.Nodes), func(node Node) bool {
		return !node.Standing || node.Region != region || node.Phase == Deleted
	})
}

func (f *standingFleet) Load(context.Context, string, time.Duration) (Snapshot, error) {
	state := f.state
	state.Nodes = slices.DeleteFunc(slices.Clone(state.Nodes), func(node Node) bool { return node.Phase == Deleted })
	return state, nil
}

func (f *standingFleet) Reserve(_ context.Context, _ string, node Node, maxNodes int) error {
	live := 0
	for _, existing := range f.state.Nodes {
		if existing.Phase != Deleted && existing.Standing == node.Standing {
			live++
		}
	}
	if live >= maxNodes {
		return errors.New("journal cap")
	}
	node.CreatedAt = f.state.ObservedAt
	f.state.Nodes = append(f.state.Nodes, node)
	return nil
}

func (f *standingFleet) Save(_ context.Context, id string, from Phase, node Node) error {
	for i, existing := range f.state.Nodes {
		if existing.ID == id && existing.Phase == from {
			node.CreatedAt, node.Region, node.Standing = existing.CreatedAt, existing.Region, existing.Standing
			f.state.Nodes[i] = node
			return nil
		}
	}
	return errors.New("journal did not have the requested node")
}

func (f *standingFleet) Unbound(_ context.Context, id string) (bool, error) { return !f.bound[id], nil }

func (f *standingFleet) ForgetIntent(_ context.Context, id string) error {
	f.state.Nodes = slices.DeleteFunc(f.state.Nodes, func(node Node) bool { return node.ID == id })
	return nil
}

func (f *standingFleet) RecordGrowth(context.Context, string, time.Time, bool) error { return nil }

func (f *standingFleet) Observe(_ context.Context, address netip.Addr) (Health, error) {
	health, ok := f.health[address]
	if !ok {
		return Health{}, errors.New("connection refused")
	}
	if health.Incarnation == "" {
		return Health{}, errors.New("timeout")
	}
	return *health, nil
}

func (f *standingFleet) SetDrain(_ context.Context, address netip.Addr, incarnation string, drain bool) error {
	health := f.health[address]
	if health == nil || health.Incarnation != incarnation {
		return errors.New("wrong node incarnation")
	}
	health.Draining = drain
	return nil
}

type standingProvider struct{ f *standingFleet }

func (p standingProvider) Create(_ context.Context, _ string, region string) (int64, bool, error) {
	p.f.creates = append(p.f.creates, region)
	p.f.nextID++
	p.f.droplets[p.f.nextID] = Droplet{ID: p.f.nextID}
	return p.f.nextID, true, nil
}

func (p standingProvider) Observe(context.Context, string) (Droplet, bool, error) {
	return Droplet{}, false, nil
}

func (p standingProvider) Inspect(_ context.Context, _ string, id int64) (Droplet, bool, error) {
	droplet, ok := p.f.droplets[id]
	return droplet, ok, nil
}

func (p standingProvider) Destroy(_ context.Context, _ string, id int64) error {
	delete(p.f.droplets, id)
	p.f.removed = append(p.f.removed, id)
	return nil
}

// current is what a node of this controller's build answers when it serves.
func current(incarnation string) Health {
	return Health{Incarnation: incarnation, Admission: true, Budget: 36000}
}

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
