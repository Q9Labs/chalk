package sfufleet

import (
	"context"
	"errors"
	"net/netip"
	"slices"
	"testing"
	"time"
)

func TestWindowReconcilerNeedsStandingNodesAndAWindowBudgetThatHoldsAClass(t *testing.T) {
	f := &windowFixture{state: Snapshot{ObservedAt: time.Now()}}
	policy := Policy{Application: "test", Capacity: Capacity{MaxNodes: 6, NodeBudget: 36000}, MonthlyNodeTime: 900 * time.Hour, Standing: twoStanding()}
	if _, err := NewReconciler(policy, f, fakeWindowProvider{f}, f); err != nil {
		t.Fatal(err)
	}
	noStanding := policy
	noStanding.Standing = nil
	if _, err := NewReconciler(noStanding, f, fakeWindowProvider{f}, f); err == nil {
		t.Fatal("accepted a plan without standing nodes")
	}
	tiny := policy
	tiny.Capacity.NodeBudget = 10000
	if _, err := NewReconciler(tiny, f, fakeWindowProvider{f}, f); err == nil {
		t.Fatal("accepted a window node too small for one unbooked class")
	}
}

func TestWindowReconcilerAcceptsTwentyWindowNodes(t *testing.T) {
	f := &windowFixture{state: Snapshot{ObservedAt: time.Now()}}
	policy := func(nodes int, budget time.Duration) Policy {
		return Policy{
			Application: "test", Capacity: Capacity{MaxNodes: nodes, NodeBudget: 36000},
			MonthlyNodeTime: budget, Standing: twoStanding(),
		}
	}
	if _, err := NewReconciler(policy(20, 20*31*24*time.Hour), f, fakeWindowProvider{f}, f); err != nil {
		t.Fatalf("rejected 20 window nodes with a full-month budget: %v", err)
	}
	if _, err := NewReconciler(policy(21, 900*time.Hour), f, fakeWindowProvider{f}, f); err == nil {
		t.Fatal("accepted more window nodes than the controller bound")
	}
	if _, err := NewReconciler(policy(20, (20*31*24+1)*time.Hour), f, fakeWindowProvider{f}, f); err == nil {
		t.Fatal("accepted a budget above every window node for 31 days")
	}
}

func TestWindowReconcilerKeepsLiveBindingsAndConfirmsDrain(t *testing.T) {
	f := newWindowFixture(t)
	address := netip.MustParseAddr("192.0.2.9")
	f.state.Nodes = []Node{{
		ID: "window-node", ProviderID: 123, Address: address, Phase: Serving, CreatedAt: f.state.ObservedAt.Add(-time.Hour),
	}}
	f.health = Health{Incarnation: "first-boot", Admission: true, Allocations: 2}
	f.bound = true
	f.calm()
	f.reconcile(t, Draining, Draining)
	if f.health.Draining {
		t.Fatal("the node no longer accepts media for its live Episode")
	}

	// An Episode can be live before it has any SFU sessions, for example
	// between creation and the first media join. A zero SFU count is not enough.
	f.health.Allocations = 0
	f.reconcile(t, Draining, Draining, Draining)

	f.bound = false
	f.reconcile(t, Draining)
	if !f.health.Draining {
		t.Fatal("the node did not drain after its last Episode ended")
	}
	f.healthErr = errors.New("single missed probe")
	f.reconcile(t, Draining)
	f.healthErr = nil
	f.reconcile(t, Draining)
	f.health.Incarnation = "second-boot"
	f.reconcile(t, Draining)
	f.reconcile(t, Deleting, Deleted)
	if f.destroyed != 123 {
		t.Fatalf("deleted Droplet %d, want 123", f.destroyed)
	}
}

func TestWindowReconcilerAdoptsAnAmbiguousCreate(t *testing.T) {
	f := newWindowFixture(t)
	f.state.Demand = Demand{Pending: unbooked(6), Bookings: []Booking{{StartsAt: f.state.ObservedAt.Add(time.Minute), EndsAt: f.state.ObservedAt.Add(time.Hour), Participants: 3}}}
	f.createErr = errors.New("lost create reply")
	if _, err := f.reconciler.Reconcile(t.Context()); !errors.Is(err, f.createErr) {
		t.Fatalf("ambiguous create: %v", err)
	}
	f.reconcile(t, Starting)
	f.droplet = Droplet{ID: 123, Address: netip.MustParseAddr("192.0.2.9"), Active: true}
	f.health = Health{Incarnation: "first-boot", Admission: true, Budget: 36000}
	// The pass that learns the address also probes it, so a booted node serves without waiting a pass.
	f.reconcile(t, Serving, Serving)
	if f.creates != 1 {
		t.Fatalf("repeated a possibly committed create: %d POSTs", f.creates)
	}
}

func TestWindowReconcilerStopsCreatingAtBudget(t *testing.T) {
	f := newWindowFixture(t)
	f.state.Demand.Pending = unbooked(20)
	f.state.NodeTime = 900 * time.Hour
	result, err := f.reconciler.Reconcile(t.Context())
	if err != nil || !result.BudgetLimited || len(f.state.Nodes) != 0 || f.creates != 0 {
		t.Fatalf("result=%+v creates=%d err=%v", result, f.creates, err)
	}
}

func TestWindowReconcilerReplacesConfirmedMissingNodeAtCapacity(t *testing.T) {
	for _, phase := range []Phase{Starting, Serving, Draining} {
		t.Run(string(phase), func(t *testing.T) {
			f := newWindowFixture(t)
			f.reconciler.policy.Capacity.MaxNodes = 1
			f.state.Demand.Pending = unbooked(9)
			f.state.Nodes = []Node{{ID: "window-node", ProviderID: 123, Phase: phase, CreatedAt: f.state.ObservedAt.Add(-minimumUptime)}}
			if phase != Starting {
				f.state.Nodes[0].Address = netip.MustParseAddr("192.0.2.9")
			}
			f.healthErr = errors.New("node is unreachable")
			f.bound = phase != Starting
			f.missing = 123
			if _, err := f.reconciler.Reconcile(t.Context()); err != nil {
				t.Fatal(err)
			}
			if node := f.state.Nodes[0]; node.Phase != Deleted || f.destroyed != 0 {
				t.Fatalf("node=%+v destroyed=%d, want absence recorded without a delete", node, f.destroyed)
			}
			if _, err := f.reconciler.Reconcile(t.Context()); err != nil || f.creates != 1 {
				t.Fatalf("replacement creates=%d err=%v", f.creates, err)
			}
		})
	}
}

func TestWindowReconcilerFencesAnIncompatibleNodeWithoutDrainingLiveMedia(t *testing.T) {
	f := newWindowFixture(t)
	f.state.Demand.Pending = unbooked(9)
	f.state.Nodes = []Node{{ID: "window-node", ProviderID: 123, Address: netip.MustParseAddr("192.0.2.9"), Phase: Serving, CreatedAt: f.state.ObservedAt}}
	f.bound = true
	f.health = Health{Incompatible: DrainRevision, Incarnation: "old-image"}
	f.reconciler.policy.Capacity.MaxNodes = 1
	f.reconcile(t, Draining, Draining)
	if f.health.Draining {
		t.Fatal("an image mismatch drained a live Episode")
	}
}

func TestWindowReconcilerDoesNotDrainARecycledControlAddress(t *testing.T) {
	f := newWindowFixture(t)
	f.state.Nodes = []Node{{ID: "window-node", ProviderID: 123, Address: netip.MustParseAddr("192.0.2.9"), Phase: Draining}}
	f.droplet = Droplet{ID: 123, Active: true, Address: netip.MustParseAddr("192.0.2.11")}
	f.health = Health{Incompatible: DrainRevision, Incarnation: "another-node"}
	if _, err := f.reconciler.Reconcile(t.Context()); err == nil || f.health.Draining || f.destroyed != 0 {
		t.Fatalf("err=%v draining=%v delete=%v; expected address mismatch only", err, f.health.Draining, f.destroyed)
	}
}

func TestWindowReconcilerRemembersAnAcceptedCreateBeforeFirstObservation(t *testing.T) {
	f := newWindowFixture(t)
	f.state.Demand.Pending = unbooked(9)
	f.createID = 123
	f.reconciler.policy.Capacity.MaxNodes = 1
	f.reconcile(t, Starting)
	if id := f.state.Nodes[0].ProviderID; id != 123 {
		t.Fatalf("provider ID=%d, want 123", id)
	}
	f.missing = 123
	f.reconcile(t, Starting)
	f.state.ObservedAt = f.state.ObservedAt.Add(minimumUptime)
	f.reconcile(t, Deleted)
}

type windowFixture struct {
	reconciler     *Reconciler
	state          Snapshot
	health         Health
	healthErr      error
	bound          bool
	droplet        Droplet
	inspectDroplet *Droplet
	createErr      error
	createRefused  bool
	createID       int64
	creates        int
	observes       int
	inspects       int
	destroyed      int64
	missing        int64
}

func newWindowFixture(t *testing.T) *windowFixture {
	t.Helper()
	f := &windowFixture{state: Snapshot{ObservedAt: time.Now()}}
	var err error
	f.reconciler, err = NewReconciler(Policy{
		Application: "test", Capacity: Capacity{MaxNodes: 6, NodeBudget: 36000},
		MonthlyNodeTime: 900 * time.Hour, Standing: twoStanding(),
	}, f, fakeWindowProvider{f}, f)
	if err != nil {
		t.Fatal(err)
	}
	return f
}

// calm makes the plan's hold without a window node already have lasted calmHold, so the next pass that finds a node
// it does not need drains it.
func (f *windowFixture) calm() {
	f.reconciler.calmSince = f.state.ObservedAt.Add(-calmHold)
}

// standingStub is a standing fleet that answers the same supply every pass.
type standingStub []Supply

func (s standingStub) StandingSupply(context.Context) []Supply { return slices.Clone(s) }

// twoStanding is the production standing fleet: two idle 36,000 packets/s nodes, which hold six unbooked classes.
func twoStanding() standingStub {
	return standingStub{
		{Boot: NodeBoot{Node: "standing-a", Incarnation: "boot-1"}, Budget: 36000, Admitting: true, Answered: true},
		{Boot: NodeBoot{Node: "standing-b", Incarnation: "boot-1"}, Budget: 36000, Admitting: true, Answered: true},
	}
}

// unbooked is n classes refused for room with no booking.
func unbooked(n int) []int {
	classes := make([]int, n)
	for i := range classes {
		classes[i] = DefaultExpectedParticipants
	}
	return classes
}

func (f *windowFixture) reconcile(t *testing.T, phases ...Phase) {
	t.Helper()
	for _, phase := range phases {
		f.state.ObservedAt = f.state.ObservedAt.Add(ReconcileEvery)
		_, err := f.reconciler.Reconcile(t.Context())
		if !errors.Is(err, f.healthErr) {
			t.Fatalf("got %v, want %v", err, f.healthErr)
		}
		if len(f.state.Nodes) != 1 || f.state.Nodes[0].Phase != phase {
			t.Fatalf("got %+v, want one %s node", f.state.Nodes, phase)
		}
		if phase != Deleted && f.destroyed != 0 {
			t.Fatalf("deleted Droplet %d while %s", f.destroyed, phase)
		}
	}
}

func (f *windowFixture) Load(context.Context, string, time.Duration) (Snapshot, error) {
	state := f.state
	state.Nodes = slices.DeleteFunc(slices.Clone(state.Nodes), func(node Node) bool { return node.Phase == Deleted })
	return state, nil
}

func (f *windowFixture) Reserve(_ context.Context, _, id string, _ int) error {
	f.state.Nodes = append(f.state.Nodes, Node{ID: id, Phase: Starting, CreatedAt: f.state.ObservedAt})
	return nil
}

func (f *windowFixture) Save(_ context.Context, id string, from Phase, node Node) error {
	for i, existing := range f.state.Nodes {
		if existing.ID == id && existing.Phase == from {
			node.CreatedAt = existing.CreatedAt
			f.state.Nodes[i] = node
			return nil
		}
	}
	return errors.New("journal did not have the requested node")
}

func (f *windowFixture) ForgetIntent(ctx context.Context, _ string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	f.state.Nodes = nil
	return nil
}

func (f *windowFixture) Unbound(context.Context, string) (bool, error) { return !f.bound, nil }

func (f *windowFixture) Observe(context.Context, netip.Addr) (Health, error) {
	return f.health, f.healthErr
}

func (f *windowFixture) SetDrain(_ context.Context, _ netip.Addr, incarnation string, drain bool) error {
	if incarnation != f.health.Incarnation {
		return errors.New("wrong node incarnation")
	}
	f.health.Draining = drain
	return nil
}

type fakeWindowProvider struct{ f *windowFixture }

func (p fakeWindowProvider) Create(context.Context, string) (int64, bool, error) {
	p.f.creates++
	return p.f.createID, !p.f.createRefused, p.f.createErr
}

func (p fakeWindowProvider) Observe(context.Context, string) (Droplet, bool, error) {
	p.f.observes++
	return p.f.droplet, p.f.droplet.ID > 0, nil
}

func (p fakeWindowProvider) Destroy(_ context.Context, _ string, id int64) error {
	p.f.destroyed = id
	return nil
}

func (p fakeWindowProvider) Inspect(_ context.Context, name string, id int64) (Droplet, bool, error) {
	p.f.inspects++
	if id == p.f.destroyed || id == p.f.missing {
		return Droplet{}, false, nil
	}
	if p.f.inspectDroplet != nil && p.f.inspectDroplet.ID == id {
		return *p.f.inspectDroplet, true, nil
	}
	if p.f.droplet.ID == id {
		return p.f.droplet, true, nil
	}
	for _, node := range p.f.state.Nodes {
		if node.ID == name && node.ProviderID == id {
			return Droplet{ID: id, Address: node.Address, Active: node.Address.IsValid()}, true, nil
		}
	}
	return Droplet{}, false, errors.New("unrecognized provider ID")
}
