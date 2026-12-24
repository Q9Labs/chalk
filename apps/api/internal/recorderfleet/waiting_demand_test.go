package recorderfleet

import (
	"context"
	"strconv"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/utilities"
	"github.com/q9labs/chalk/apps/api/internal/workeridentity"
)

// busyFleet is a provider and runtime whose machines boot at once and then each hold one class.
type busyFleet struct {
	deletingFixture
	classes int
	nodes   []Node
	workers map[string]NodeIdentity
}

func (f *busyFleet) GetDemand(context.Context, PoolKey) (Demand, error) {
	return Demand{Revision: "demand-1", DesiredNodes: f.classes, HeldStarts: f.classes, QueuedJobs: f.classes - len(f.workers), ObservedAt: time.Now(),
		CaptureCapacity: &CaptureCapacityDemand{SlotDemand: f.classes}}, nil
}

func (f *busyFleet) ListNodes(context.Context, PoolKey) ([]Node, error) { return f.nodes, nil }

func (f *busyFleet) EnsureNode(_ context.Context, request EnsureNodeRequest) (Node, error) {
	node := Node{ProviderID: strconv.Itoa(1000 + len(f.nodes)), Name: request.Name, Status: "active", Region: request.Release.Region, Size: request.Release.Size,
		ImageID: request.Release.ImageID, Tags: request.RequiredTags, FirewallIDs: []string{request.Release.FirewallID}, BootGeneration: request.BootGeneration, CreatedAt: time.Now()}
	f.nodes = append(f.nodes, node)
	return node, nil
}

func (f *busyFleet) EnsureBootstrap(_ context.Context, request BootstrapRequest) (NodeIdentity, error) {
	worker, err := utilities.NewID()
	if err != nil {
		return NodeIdentity{}, err
	}
	f.workers[request.ProviderID] = NodeIdentity{ProviderID: request.ProviderID, WorkerID: worker.String(), Role: workeridentity.RoleCapture, BootGeneration: request.BootGeneration}
	return f.workers[request.ProviderID], nil
}

func (f *busyFleet) ObserveNodes(context.Context, PoolKey) ([]NodeObservation, error) {
	var observations []NodeObservation
	for _, node := range f.nodes {
		if identity, booted := f.workers[node.ProviderID]; booted {
			observations = append(observations, NodeObservation{Identity: identity, Ready: true, AdmissionOpen: true, ReadyCapacity: 1, ActiveLeases: 1, ObservedAt: time.Now(), LeasesObservedAt: time.Now()})
		}
	}
	return observations, nil
}

// Classes may now wait, so demand can stay above the largest fleet for a whole class. The fleet must fill up and keep
// serving, not close or replace machines that are recording.
func TestAFleetWithMoreClassesThanMachinesStaysFullAndOpen(t *testing.T) {
	const classes, maximum = 30, 10
	fleet := &busyFleet{classes: classes, workers: map[string]NodeIdentity{}, deletingFixture: deletingFixture{journal: NewJournal()}}
	base := newDeletingReconciler(t, &fleet.deletingFixture)
	config := base.config
	config.MaxNodes = maximum
	reconciler, err := NewReconciler(config, fleet, fleet, fleet, fleet, fleet)
	if err != nil {
		t.Fatal(err)
	}
	pass := func(number int) Result {
		t.Helper()
		result, err := reconciler.Reconcile(t.Context())
		if err != nil {
			t.Fatalf("pass %d failed with %d machines: %v", number, len(fleet.nodes), err)
		}
		if len(fleet.nodes) > maximum {
			t.Fatalf("pass %d opened machine %d of at most %d", number, len(fleet.nodes), maximum)
		}
		return result
	}
	filled := 0
	for ; filled < 20*maximum && len(fleet.workers) < maximum; filled++ {
		pass(filled)
	}
	for number := range 20 {
		result := pass(filled + number)
		if number > 2 && (result.Action != ActionNone || !result.Projection.AdmissionOpen || result.Projection.ReadyCapacity != maximum) {
			t.Fatalf("with %d classes for %d machines the fleet does %q and reports %+v, want it open with %d recorders", classes, maximum, result.Action, result.Projection, maximum)
		}
	}
}
