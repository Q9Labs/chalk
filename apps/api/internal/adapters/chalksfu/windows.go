package chalksfu

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"slices"
	"time"

	runtimeconfig "github.com/q9labs/chalk/apps/api/internal/config"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
)

const (
	windowControlPort = 8443
	// WindowPacketBudget is the packets/s a window node must be configured for (node.json's s-2vcpu-2gb); the window
	// plan counts a booting node at it until the node's /readyz answers.
	WindowPacketBudget = 36000
	// MinWindowPacketBudget is the lowest packets/s budget a window node may report without being drained. It sits
	// below WindowPacketBudget so nodes can move to a 30,000 budget without the API draining them; the plan's supply
	// stays WindowPacketBudget until nodes report the lower budget.
	MinWindowPacketBudget = 30000
)

type WindowDirectory struct {
	List func(context.Context) ([]sfufleet.Route, error)
	Gone func(context.Context, string) (bool, error)
	// Growth reads the window controller's last word on adding room; nil means a call that finds no room is refused.
	Growth func(context.Context) (sfufleet.Growth, error)
}

type windowAdapter struct {
	sfufleet.Route
	adapter *Adapter
	addedAt time.Time
}

// LoadWindowNodes configures the directory before the fleet starts probing.
func (f *Fleet) LoadWindowNodes(directory WindowDirectory) {
	f.windowDirectory = directory
}

func (f *Fleet) refreshWindows(ctx context.Context) {
	if f.windowDirectory.List == nil {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	entries, err := f.windowDirectory.List(ctx)
	if err == nil {
		err = f.replaceWindows(entries)
	}
	growth, growthErr := f.readGrowth(ctx)
	err = errors.Join(err, growthErr)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.growth = growth
	if err != nil && !f.directoryFailed && ctx.Err() != context.Canceled && f.log != nil {
		f.log.WarnContext(ctx, "chalk sfu window directory unavailable", "err", err)
	}
	f.directoryFailed = err != nil
}

// readGrowth reads the controller's last word on adding room, stamped with when this replica read it. A failed read
// says nothing, so the replica refuses a call that finds no room until a read succeeds.
func (f *Fleet) readGrowth(ctx context.Context) (growthReading, error) {
	if f.windowDirectory.Growth == nil {
		return growthReading{}, nil
	}
	growth, err := f.windowDirectory.Growth(ctx)
	if err != nil {
		return growthReading{}, err
	}
	return growthReading{Growth: growth, at: time.Now()}, nil
}

// A missing directory entry is not a loss signal: the replica may not have
// polled since placement. Only the journal can confirm a removed window node.
func (f *Fleet) windowGone(ctx context.Context, node string) bool {
	if !mediaplane.IsWindowNode(node) || f.windowDirectory.Gone == nil {
		return false
	}
	if _, err := f.Node(node); err == nil {
		return false
	}
	gone, err := f.windowDirectory.Gone(ctx, node)
	return err == nil && gone
}

func (f *Fleet) replaceWindows(entries []sfufleet.Route) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	next := make([]windowAdapter, 0, len(entries))
	for _, entry := range entries {
		if !mediaplane.IsWindowNode(entry.ID) || !entry.Address.Is4() ||
			slices.ContainsFunc(next, func(item windowAdapter) bool { return item.ID == entry.ID }) {
			return fmt.Errorf("invalid window node directory entry")
		}
		index := slices.IndexFunc(f.windows, func(item windowAdapter) bool { return item.ID == entry.ID })
		if index >= 0 {
			existing := f.windows[index]
			if existing.Address != entry.Address || existing.Region != entry.Region || existing.Standing != entry.Standing {
				return fmt.Errorf("window node control address, region or role changed")
			}
			next = append(next, windowAdapter{entry, existing.adapter, existing.addedAt})
			continue
		}
		node := runtimeconfig.ChalkSFUNode{ID: entry.ID, ControlURL: "https://" + netip.AddrPortFrom(entry.Address, windowControlPort).String(), Region: entry.Region}
		adapter, err := newAdapter(f.config, node, f.client)
		if err != nil {
			return err
		}
		next = append(next, windowAdapter{entry, adapter, time.Now()})
	}
	for _, old := range f.windows {
		if !slices.ContainsFunc(next, func(item windowAdapter) bool { return item.ID == old.ID }) {
			delete(f.loads, old.ID)
			delete(f.seen, old.ID)
			delete(f.verdicts, old.ID)
			delete(f.inflight, old.ID)
		}
	}
	f.windows = next
	f.rebuildPlacement()
	return nil
}

func (f *Fleet) nodeLocked(id string) *Adapter {
	for _, node := range f.nodes {
		if node.node == id {
			return node
		}
	}
	for _, window := range f.windows {
		if window.ID == id {
			return window.adapter
		}
	}
	return nil
}

// rebuildPlacement orders placement: the static standing nodes, the window controller's standing nodes, which place
// like static ones by their region, and then the demand window nodes, which take a class only when no standing node
// holds it.
func (f *Fleet) rebuildPlacement() {
	f.placementOrder = append(f.placementOrder[:0], f.nodes...)
	for _, standing := range []bool{true, false} {
		for _, window := range f.windows {
			if window.Accepting && window.Standing == standing {
				f.placementOrder = append(f.placementOrder, window.adapter)
			}
		}
		if standing {
			f.standingPlaced = len(f.placementOrder)
		}
	}
}
