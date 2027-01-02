package sfufleet

import (
	"context"
	"errors"
	"net/netip"
	"testing"
	"time"
)

func TestWindowReconcilerCreatesEveryNeededNodeInOnePass(t *testing.T) {
	for _, tc := range []struct {
		name      string
		maxNodes  int
		nodeTime  time.Duration
		createErr error
		creates   int
		limited   bool
	}{
		// 30 unbooked classes of 11,520: the two standing nodes hold 6, each window node 3, so 24 need 8 nodes, and
		// the two spare starts a ninth.
		{name: "all needed", maxNodes: 20, creates: 9},
		{name: "node cap", maxNodes: 3, creates: 3},
		// The budget keeps a Lookahead of node time per node, including the one being created.
		{name: "budget", maxNodes: 20, nodeTime: 900*time.Hour - 2*minimumNodeTime, creates: 2, limited: true},
		{name: "failed create", maxNodes: 20, createErr: errors.New("provider refused"), creates: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newWindowFixture(t)
			f.reconciler.policy.Capacity.MaxNodes = tc.maxNodes
			f.state.Demand.Pending = unbooked(30)
			f.state.NodeTime = tc.nodeTime
			f.createErr = tc.createErr
			result, err := f.reconciler.Reconcile(t.Context())
			if !errors.Is(err, tc.createErr) {
				t.Fatalf("err=%v, want %v", err, tc.createErr)
			}
			if f.creates != tc.creates || result.BudgetLimited != tc.limited {
				t.Fatalf("creates=%d limited=%v, want %d and %v", f.creates, result.BudgetLimited, tc.creates, tc.limited)
			}
			if tc.createErr == nil && result.Starting != tc.creates {
				t.Fatalf("starting=%d, want the %d new nodes", result.Starting, tc.creates)
			}
		})
	}
}

func TestWindowReconcilerWaitsForABootingNodeWithoutFailingThePass(t *testing.T) {
	f := newWindowFixture(t)
	f.state.Demand.Pending = unbooked(9)
	f.reconciler.policy.Capacity.MaxNodes = 1
	f.state.Nodes = []Node{{ID: "window-node", ProviderID: 123, Address: netip.MustParseAddr("192.0.2.9"), Phase: Starting, CreatedAt: f.state.ObservedAt}}
	f.health, f.healthErr = Health{}, errors.New("connection refused")
	result, err := f.reconciler.Reconcile(t.Context())
	if err != nil || f.state.Nodes[0].Phase != Starting || result.NextPass() != StartingEvery {
		t.Fatalf("err=%v node=%+v next=%v; a booting node is not a failed pass", err, f.state.Nodes[0], result.NextPass())
	}
	f.health, f.healthErr = Health{Incarnation: "first-boot", Admission: true}, nil
	if _, err := f.reconciler.Reconcile(t.Context()); err != nil || f.state.Nodes[0].Phase != Serving {
		t.Fatalf("err=%v node=%+v, want serving once /readyz admits", err, f.state.Nodes[0])
	}
}

func TestWindowReconcilerPacesPassesByBootingNodesAndFleetSize(t *testing.T) {
	for _, tc := range []struct {
		result        Result
		next, spacing time.Duration
	}{
		{result: Result{}, next: ReconcileEvery, spacing: StartingEvery},
		{result: Result{Serving: 2}, next: ReconcileEvery, spacing: 4 * time.Second},
		{result: Result{Starting: 1}, next: StartingEvery, spacing: StartingEvery},
		{result: Result{Starting: 2, Serving: 1}, next: 6 * time.Second, spacing: 6 * time.Second},
		{result: Result{Starting: 3, Serving: 6, Draining: 1}, next: ReconcileEvery, spacing: ReconcileEvery},
	} {
		if next, spacing := tc.result.NextPass(), tc.result.Spacing(); next != tc.next || spacing != tc.spacing {
			t.Errorf("%+v: next=%v spacing=%v, want %v and %v", tc.result, next, spacing, tc.next, tc.spacing)
		}
	}
}

// A create the provider refused before sending, as the pass's deadline ran out, still releases its reservation, so
// the next pass can launch the node.
func TestWindowReconcilerReleasesARefusedCreateAfterThePassDeadline(t *testing.T) {
	f := newWindowFixture(t)
	f.state.Demand.Pending = unbooked(9)
	f.reconciler.policy.Capacity.MaxNodes = 1
	f.createRefused, f.createErr = true, context.DeadlineExceeded
	expired, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := f.reconciler.create(expired, Node{}, 1); !errors.Is(err, context.DeadlineExceeded) || len(f.state.Nodes) != 0 {
		t.Fatalf("err=%v nodes=%+v, want the reservation released", err, f.state.Nodes)
	}
	f.createRefused, f.createErr = false, nil
	if _, err := f.reconciler.Reconcile(t.Context()); err != nil || f.creates != 2 {
		t.Fatalf("err=%v creates=%d, want the next pass to launch", err, f.creates)
	}
}
