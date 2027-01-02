package sfufleet

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/netip"
	"slices"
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
