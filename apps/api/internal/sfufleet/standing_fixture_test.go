package sfufleet

import (
	"context"
	"errors"
	"slices"
)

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
		{Boot: NodeBoot{Node: "standing-a", Incarnation: "boot-1"}, Budget: 36000, Sizes: nodeTable, Admitting: true, Answered: true},
		{Boot: NodeBoot{Node: "standing-b", Incarnation: "boot-1"}, Budget: 36000, Sizes: nodeTable, Admitting: true, Answered: true},
	}
}

// unbooked is n classes refused for room with no booking, in the home region.
func unbooked(n int) []PendingClass {
	classes := make([]PendingClass, n)
	for i := range classes {
		classes[i] = PendingClass{Expected: DefaultExpectedParticipants}
	}
	return classes
}

// pending is refused classes of these sizes in the home region.
func pending(sizes ...int) []PendingClass {
	classes := make([]PendingClass, len(sizes))
	for i, size := range sizes {
		classes[i] = PendingClass{Expected: size}
	}
	return classes
}

type fakeWindowProvider struct{ f *windowFixture }

func (p fakeWindowProvider) Create(_ context.Context, _, region string) (int64, bool, error) {
	p.f.creates++
	p.f.createdIn = append(p.f.createdIn, region)
	if failure, ok := p.f.createFails[region]; ok {
		return 0, failure.pending, failure.err
	}
	return p.f.createID, !p.f.createRefused, p.f.createErr
}

func (p fakeWindowProvider) Observe(context.Context, string, string) (Droplet, bool, error) {
	p.f.observes++
	return p.f.droplet, p.f.droplet.ID > 0, nil
}

func (p fakeWindowProvider) Destroy(_ context.Context, _, _ string, id int64) error {
	p.f.destroyed = id
	return nil
}

func (p fakeWindowProvider) Inspect(_ context.Context, name, _ string, id int64) (Droplet, bool, error) {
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
