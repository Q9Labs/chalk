package sfufleet

import (
	"errors"
	"net/netip"
	"slices"
	"testing"
	"time"
)

// regionalStanding is an idle sgp1 node and a fra1 node with room for no more classes.
func regionalStanding() standingStub {
	return standingStub{
		{Boot: NodeBoot{Node: "sgp1-a", Incarnation: "boot-1"}, Region: "sgp1", Budget: 36000, Sizes: nodeTable, Admitting: true, Answered: true},
		{Boot: NodeBoot{Node: "fra1-a", Incarnation: "boot-1"}, Region: "fra1", Budget: 36000, Reserved: 35000, Sizes: nodeTable, Admitting: true, Answered: true},
	}
}

func newRegionalFixture(t *testing.T, standing standingStub, regions ...string) *windowFixture {
	t.Helper()
	f := &windowFixture{state: Snapshot{ObservedAt: time.Now()}}
	var err error
	f.reconciler, err = NewReconciler(Policy{
		Application: "test", Capacity: Capacity{MaxNodes: 6, NodeBudget: 36000},
		MonthlyNodeTime: 900 * time.Hour, Standing: standing, Regions: regions,
	}, f, fakeWindowProvider{f}, f)
	if err != nil {
		t.Fatal(err)
	}
	return f
}

func inRegion(region string, classes []PendingClass) []PendingClass {
	for i := range classes {
		classes[i].Region = region
	}
	return classes
}

func TestWindowRegionsOpenANodeWhereTheStandingNodeIsFull(t *testing.T) {
	f := newRegionalFixture(t, regionalStanding(), "sgp1", "fra1")
	// A window node holds three unbooked classes on nodeTable: this one and the two of the reserve.
	f.state.Demand.Pending = inRegion("fra1", unbooked(1))
	result, err := f.reconciler.Reconcile(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(f.createdIn, []string{"fra1"}) || result.Regions != "sgp1=0 fra1=1" {
		t.Fatalf("created in %v, plan %q: want one fra1 node while sgp1 stays idle", f.createdIn, result.Regions)
	}
	if len(f.state.Nodes) != 1 || f.state.Nodes[0].Region != "fra1" {
		t.Fatalf("journal %+v: want the node recorded in fra1", f.state.Nodes)
	}
}

// The fra1 standing node nearly full keeps no reserve, so fra1 opens a node before any class is refused there.
func TestWindowRegionsKeepAReserveWhereAStandingNodeRuns(t *testing.T) {
	f := newRegionalFixture(t, regionalStanding(), "sgp1", "fra1")
	if _, err := f.reconciler.Reconcile(t.Context()); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(f.createdIn, []string{"fra1"}) {
		t.Fatalf("created in %v, want fra1 to restore its reserve", f.createdIn)
	}
}

// A region with no standing node holds no idle window node: it opens one only for its own demand.
func TestWindowRegionsHoldNoIdleNodeWhereNoStandingNodeRuns(t *testing.T) {
	standing := standingStub{regionalStanding()[0]}
	f := newRegionalFixture(t, standing, "sgp1", "fra1")
	if result, err := f.reconciler.Reconcile(t.Context()); err != nil || f.creates != 0 {
		t.Fatalf("result %+v err %v created in %v: want no node without demand", result, err, f.createdIn)
	}
	f.state.Demand.Pending = inRegion("fra1", unbooked(1))
	if _, err := f.reconciler.Reconcile(t.Context()); err != nil || !slices.Equal(f.createdIn, []string{"fra1"}) {
		t.Fatalf("err %v created in %v: want a fra1 node for the fra1 class", err, f.createdIn)
	}
}

func TestWindowRegionsShareTheNodeCapInTurn(t *testing.T) {
	standing := regionalStanding()
	standing[0].Reserved = 35000
	f := newRegionalFixture(t, standing, "sgp1", "fra1")
	f.reconciler.policy.Capacity.MaxNodes = 3
	f.state.Demand.Pending = append(inRegion("sgp1", pending(12, 12, 12, 12)), inRegion("fra1", pending(12, 12, 12, 12))...)
	result, err := f.reconciler.Reconcile(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	// A class of 12 takes a whole node on nodeTable, so each region needs four and one more for its reserve.
	if result.Regions != "sgp1=5 fra1=5" {
		t.Fatalf("plan %q: want each region short five nodes", result.Regions)
	}
	if !slices.Equal(f.createdIn, []string{"sgp1", "fra1", "sgp1"}) {
		t.Fatalf("created in %v: want the three slots under the cap shared in turn", f.createdIn)
	}
}

// A class bound to a fra1 node grows there; a class whose node the plan does not know is packed again at home.
func TestWindowRegionsCountLiveClassesWhereTheirNodeRuns(t *testing.T) {
	regions := splitByRegion([]string{"sgp1", "fra1"}, Demand{Live: []LiveClass{
		{Boot: NodeBoot{Node: "fra1-a", Incarnation: "boot-1"}, Participants: 2, Expected: 4},
		{Boot: NodeBoot{Node: "gone", Incarnation: "boot-1"}, Participants: 2, Expected: 4},
	}, Bookings: []Booking{{Participants: 3}}}, regionalStanding())
	if len(regions[1].demand.Live) != 1 || regions[1].demand.Live[0].Boot.Node != "fra1-a" {
		t.Fatalf("fra1 demand %+v: want the class on fra1-a", regions[1].demand)
	}
	if len(regions[0].demand.Live) != 1 || len(regions[0].demand.Bookings) != 1 || len(regions[1].demand.Bookings) != 0 {
		t.Fatalf("home demand %+v: want the lost class and every booking", regions[0].demand)
	}
}

// One region, as every controller.env before regions, plans and journals exactly as a controller that names none:
// every node and class counts in one fleet, and the nodes it opens record no region.
func TestWindowRegionsWithOneRegionPlanAsBefore(t *testing.T) {
	run := func(regions ...string) (Result, *windowFixture) {
		f := newRegionalFixture(t, regionalStanding(), regions...)
		f.state.Demand.Pending = append(inRegion("fra1", pending(12, 12, 12)), unbooked(6)...)
		result, err := f.reconciler.Reconcile(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		return result, f
	}
	legacy, before := run()
	single, after := run("sgp1")
	if legacy != single || !slices.Equal(before.createdIn, after.createdIn) || single.Regions != "" {
		t.Fatalf("one region %+v created in %v, none %+v created in %v: want the same plan", single, after.createdIn, legacy, before.createdIn)
	}
	for _, node := range after.state.Nodes {
		if node.Region != "" {
			t.Fatalf("journal %+v: a one-region controller recorded a region", after.state.Nodes)
		}
	}
}

func TestWindowRegionsReopenADrainingNodeOnlyForItsOwnRegion(t *testing.T) {
	standing := regionalStanding()
	standing[0].Reserved = 35000
	f := newRegionalFixture(t, standing, "sgp1", "fra1")
	f.reconciler.policy.Capacity.MaxNodes = 1
	f.state.Nodes = []Node{{ID: "window-fra1", Region: "fra1", ProviderID: 123, Address: netip.MustParseAddr("192.0.2.9"), Phase: Draining, CreatedAt: f.state.ObservedAt}}
	f.bound = true
	f.health = Health{Incarnation: "first-boot", Admission: true, Budget: 36000}
	f.state.Demand.Pending = inRegion("sgp1", unbooked(3))
	// fra1's standing node keeps no reserve, so fra1 needs the node back however sgp1 does.
	f.state.Demand.Pending = append(f.state.Demand.Pending, inRegion("fra1", unbooked(1))...)
	if _, err := f.reconciler.Reconcile(t.Context()); err != nil || f.state.Nodes[0].Phase != Serving {
		t.Fatalf("err %v journal %+v: want the fra1 node reopened for fra1", err, f.state.Nodes)
	}

	g := newRegionalFixture(t, standingStub{standing[0]}, "sgp1", "fra1")
	g.reconciler.policy.Capacity.MaxNodes = 1
	g.state.Nodes = slices.Clone(f.state.Nodes)
	g.state.Nodes[0].Phase = Draining
	g.bound = true
	g.health = f.health
	g.state.Demand.Pending = inRegion("sgp1", unbooked(3))
	if _, err := g.reconciler.Reconcile(t.Context()); err != nil || g.state.Nodes[0].Phase != Draining {
		t.Fatalf("err %v journal %+v: want the fra1 node left draining while only sgp1 needs room", err, g.state.Nodes)
	}
}

func TestWindowRegionsMustBeNamedOnce(t *testing.T) {
	f := &windowFixture{state: Snapshot{ObservedAt: time.Now()}}
	for _, regions := range [][]string{{"sgp1", "sgp1"}, {"sgp1", ""}} {
		policy := Policy{Application: "test", Capacity: Capacity{MaxNodes: 6, NodeBudget: 36000}, MonthlyNodeTime: 900 * time.Hour, Standing: twoStanding(), Regions: regions}
		if _, err := NewReconciler(policy, f, fakeWindowProvider{f}, f); err == nil {
			t.Fatalf("accepted regions %q", regions)
		}
	}
}

// A booked class refused near a fra1 caller opens room in fra1, while bookings with no refusal stay at home.
func TestWindowRegionsCountARefusedBookingWhereItsCallerIs(t *testing.T) {
	now := time.Now()
	regions := splitByRegion([]string{"sgp1", "fra1"}, Demand{Bookings: []Booking{
		{StartsAt: now, EndsAt: now.Add(time.Hour), Participants: 8, Region: "fra1"},
		{StartsAt: now, EndsAt: now.Add(time.Hour), Participants: 4},
	}}, regionalStanding())
	if len(regions[1].demand.Bookings) != 1 || regions[1].demand.Bookings[0].Participants != 8 || len(regions[0].demand.Bookings) != 1 {
		t.Fatalf("home %+v fra1 %+v: want the refused booking in fra1", regions[0].demand.Bookings, regions[1].demand.Bookings)
	}
}

// With one slot left, a region whose creates the provider refuses frees its slot for the next region, while a create
// whose outcome is unknown keeps holding it.
func TestWindowRegionsShareTheLastSlotByWhatAFailedCreateHolds(t *testing.T) {
	for _, pending := range []bool{false, true} {
		standing := regionalStanding()
		standing[0].Reserved = 35000
		f := newRegionalFixture(t, standing, "sgp1", "fra1")
		f.reconciler.policy.Capacity.MaxNodes = 1
		f.createFails = map[string]createFailure{"sgp1": {pending: pending, err: errors.New("sgp1 create failed")}}
		f.state.Demand.Pending = append(inRegion("sgp1", unbooked(1)), inRegion("fra1", unbooked(1))...)
		if _, err := f.reconciler.Reconcile(t.Context()); err == nil {
			t.Fatal("a failed create reported no problem")
		}
		want := []string{"sgp1", "fra1"}
		if pending {
			want = want[:1]
		}
		if !slices.Equal(f.createdIn, want) {
			t.Errorf("pending=%v: created in %v, want %v", pending, f.createdIn, want)
		}
	}
}

// The regions a controller keeps standing nodes in and the regions demand opens windows in work together: a standing
// node it starts or keeps is its region's supply, and a full one opens a demand node there and not at home.
func TestWindowRegionsPlanOnTheStandingNodesTheControllerKeeps(t *testing.T) {
	f := newStandingFleet(t, "sgp1", "fra1")
	f.r.policy.Regions = []string{"sgp1", "fra1"}
	f.pass()
	f.pass()
	if !slices.Equal(f.creates, []string{"sgp1", "fra1"}) {
		t.Fatalf("created in %v, want one standing node a region and no demand node while they boot", f.creates)
	}
	f.boot(current("boot-1"))
	f.pass()
	f.health[f.standing("fra1")[0].Address].Reserved = 35000
	f.state.Demand.Pending = inRegion("fra1", unbooked(1))
	f.pass()
	if last := f.state.Nodes[len(f.state.Nodes)-1]; len(f.creates) != 3 || last.Region != "fra1" || last.Standing {
		t.Fatalf("created in %v, last %+v: want one demand node in fra1", f.creates, last)
	}
}

// Standing nodes count toward neither the demand cap nor a region's reopened nodes: a replaced standing node that
// still drains stays draining, and demand in its region gets a node of its own.
func TestWindowRegionsNeverReopenAReplacedStandingNode(t *testing.T) {
	f := newStandingFleet(t, "sgp1", "fra1")
	f.r.policy.Regions, f.r.policy.Capacity.MaxNodes = []string{"sgp1", "fra1"}, 1
	f.serving("sgp1", time.Hour, current("sgp1-boot"))
	old := f.serving("fra1", 2*time.Hour, current("old-boot"))
	full := current("new-boot")
	full.Reserved = 35000
	f.serving("fra1", time.Hour, full)
	f.bound[old.ID] = true
	f.state.Nodes[1].Phase = Draining
	f.state.Demand.Pending = inRegion("fra1", unbooked(1))
	f.pass()
	if node := f.node(old.ID); node.Phase != Draining || !slices.Equal(f.creates, []string{"fra1"}) {
		t.Fatalf("old node %s, created in %v: want it draining and one new demand node in fra1", node.Phase, f.creates)
	}
}
