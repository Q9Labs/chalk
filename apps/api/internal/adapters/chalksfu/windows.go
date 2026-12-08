package chalksfu

import (
	"context"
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
	// windowPacketBudget is the packets/s a window node must be configured for to serve its four class slots.
	windowPacketBudget = 36000
)

type WindowDirectory struct {
	List func(context.Context) ([]sfufleet.Route, error)
	Gone func(context.Context, string) (bool, error)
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
	f.mu.Lock()
	defer f.mu.Unlock()
	if err != nil && !f.directoryFailed && ctx.Err() != context.Canceled && f.log != nil {
		f.log.WarnContext(ctx, "chalk sfu window directory unavailable", "err", err)
	}
	f.directoryFailed = err != nil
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
			if existing.Address != entry.Address {
				return fmt.Errorf("window node control address changed")
			}
			next = append(next, windowAdapter{entry, existing.adapter, existing.addedAt})
			continue
		}
		node := runtimeconfig.ChalkSFUNode{ID: entry.ID, ControlURL: "https://" + netip.AddrPortFrom(entry.Address, windowControlPort).String()}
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

func (f *Fleet) rebuildPlacement() {
	f.placementOrder = f.placementOrder[:0]
	for _, node := range f.nodes {
		if !f.standbys[node.node] {
			f.placementOrder = append(f.placementOrder, node)
		}
	}
	for _, window := range f.windows {
		if window.Accepting {
			f.placementOrder = append(f.placementOrder, window.adapter)
		}
	}
	for _, node := range f.nodes {
		if f.standbys[node.node] {
			f.placementOrder = append(f.placementOrder, node)
		}
	}
}
