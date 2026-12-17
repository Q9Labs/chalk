package chalksfu

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
	"github.com/q9labs/chalk/features/media/sfu/protocol"
)

type testNode struct {
	id       string
	budget   int
	reserved int
	window   bool
	standing bool // a window node the controller keeps as a standing node in its region
	guarded  bool
	draining bool
	region   string
	oldNode  bool  // predates episodePackets
	admit    int   // the measured line it reports, zero on a node that predates measured admission
	actual   int   // the packets/s it forwards
	table    []int // the node's episodePackets when not the default table
}

type holds struct {
	mu   sync.Mutex
	sent []protocol.ReserveEpisodeRequest
	done chan struct{}
}

func placementFleet(t *testing.T, nodes ...testNode) (*Fleet, *holds) {
	t.Helper()
	sent := &holds{done: make(chan struct{}, 16)}
	fleet := &Fleet{
		loads: map[string]nodeLoad{}, seen: map[string]sighting{}, verdicts: map[string]verdict{}, inflight: map[string][]*charge{},
		reserveHold: func(_ context.Context, _ *Adapter, request protocol.ReserveEpisodeRequest) error {
			sent.mu.Lock()
			sent.sent = append(sent.sent, request)
			sent.mu.Unlock()
			sent.done <- struct{}{}
			return nil
		},
	}
	for _, node := range nodes {
		adapter := &Adapter{node: node.id, region: node.region}
		if node.window {
			fleet.windows = append(fleet.windows, windowAdapter{Route: sfufleet.Route{ID: node.id, Accepting: true, Region: node.region, Standing: node.standing}, adapter: adapter})
		} else {
			fleet.nodes = append(fleet.nodes, adapter)
		}
	}
	fleet.rebuildPlacement()
	for _, node := range nodes {
		fleet.probe(node, time.Now())
	}
	return fleet, sent
}

func (f *Fleet) probe(node testNode, at time.Time) {
	ready := protocol.ReadyResponse{
		Protocol: protocol.WireProtocol, NodeIncarnation: "0a1b2c3d", PacketBudget: node.budget, ReservedPackets: node.reserved,
		NewEpisodePackets: sizes[0], EpisodePackets: sizes, AdmitPackets: node.admit, ActualPackets: node.actual,
	}
	if node.table != nil {
		ready.EpisodePackets = node.table
	}
	if node.oldNode {
		ready.EpisodePackets = nil
	}
	ready.Draining = node.draining
	if node.guarded {
		ready.Host.AdmissionReason = "cpu_steal"
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.record(context.Background(), node.id, ready, at)
}
