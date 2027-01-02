package providerbridge

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// The Chalk SFU forwards a granted source only while its lease lasts (60 s by
// default). Renewing every 5 s keeps a live grant many renewals clear of expiry,
// so an API restart that answers again within the lease never stops a call.
const (
	SourceLeaseRenewInterval = 5 * time.Second
	sourceLeasePageSize      = 512
	sourceLeaseCallTimeout   = 2 * time.Second
)

// SourceGrant is a confirmed grant whose durable authorization still stands: the
// Episode is live on the Chalk SFU, the Participant is present with the source's
// capability, and no stop was decided at or after the grant's revision.
type SourceGrant struct {
	TenantID      utilities.ID
	EpisodeID     utilities.ID
	Node          string
	Generation    int64 // the Episode's binding generation
	ParticipantID utilities.ID
	Source        mediaplane.PublicationSource
	Revision      int64
}

// RenewableGrants pages the standing grants in (tenant, Episode, Participant,
// source) order, starting after the key of the given grant.
type RenewableGrants interface {
	ListRenewableSourceGrants(ctx context.Context, after SourceGrant, limit int) ([]SourceGrant, error)
}

// SourceLeases re-sends every standing grant to its node at the grant's own
// revision. It reads authorization from Postgres rather than from what was
// delivered, so a revoke the node never received still stops renewal, and the
// node drops the source once its lease runs out. A renewal can never undo a newer
// revoke, because the node ignores a control older than the one it holds.
//
// After a complete pass it tells every node the pass reached. A node that hears passes can tell a
// withdrawn grant, which a pass no longer renews, from an API or database outage, which ends the
// passes, and keeps a call's media through the outage.
type SourceLeases struct {
	grants   RenewableGrants
	nodes    ChalkNodes
	fleet    LeasePassNodes
	interval time.Duration
	pageSize int
}

// LeasePassNode is an SFU node that is told of complete renewal passes. LeasePass returns
// ErrUnsupportedOperation from a node too old to hear of them.
type LeasePassNode interface {
	NodeID() string
	LeasePass(context.Context) error
}

// LeasePassNodes lists every node of the fleet, also those that hold no grant.
type LeasePassNodes func() []LeasePassNode

// LeasePassNodesOf adapts a fleet's list of its own adapters.
func LeasePassNodesOf[A LeasePassNode](fleet func() []A) LeasePassNodes {
	return func() []LeasePassNode {
		adapters := fleet()
		nodes := make([]LeasePassNode, len(adapters))
		for index, adapter := range adapters {
			nodes[index] = adapter
		}
		return nodes
	}
}

func NewSourceLeases(grants RenewableGrants, nodes ChalkNodes, fleet LeasePassNodes) SourceLeases {
	return SourceLeases{grants: grants, nodes: nodes, fleet: fleet, interval: SourceLeaseRenewInterval, pageSize: sourceLeasePageSize}
}

// Run renews at once and then on every interval until ctx ends.
func (l SourceLeases) Run(ctx context.Context) {
	ticker := time.NewTicker(l.interval)
	defer ticker.Stop()
	for {
		if err := l.Renew(ctx); err != nil && ctx.Err() == nil {
			slog.WarnContext(ctx, "Source lease renewal failed", "event", "sfu.source_lease_renewal_failed", "error", err.Error())
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// Renew sends one grant for every standing source, one request per Episode and
// node. A node that fails is skipped for the rest of the pass, so one dead node
// cannot stall renewal for the others, and hears of no pass, because its grants were
// not all renewed. A failed read of the grants ends the pass for every node.
func (l SourceLeases) Renew(ctx context.Context) error {
	failed := map[string]bool{}
	after := SourceGrant{}
	for {
		page, err := l.grants.ListRenewableSourceGrants(ctx, after, l.pageSize)
		if err != nil {
			return err
		}
		for start := 0; start < len(page); {
			end := start + 1
			for end < len(page) && sameEpisode(page[start], page[end]) {
				end++
			}
			l.renewEpisode(ctx, page[start:end], failed)
			start = end
		}
		if len(page) < l.pageSize {
			l.announcePass(ctx, failed)
			return nil
		}
		after = page[len(page)-1]
	}
}

func (l SourceLeases) renewEpisode(ctx context.Context, grants []SourceGrant, failed map[string]bool) {
	first := grants[0]
	if failed[first.Node] {
		return
	}
	controls := make([]mediaplane.SourceControl, 0, len(grants)+1)
	for _, grant := range grants {
		controls = append(controls, mediaplane.SourceControl{ParticipantID: grant.ParticipantID.String(), Source: grant.Source, Action: mediaplane.SourceGrant, Revision: grant.Revision})
		// Tab audio is published with the screen and follows its grant.
		if companion, ok := grant.Source.Companion(); ok {
			controls = append(controls, mediaplane.SourceControl{ParticipantID: grant.ParticipantID.String(), Source: companion, Action: mediaplane.SourceGrant, Revision: grant.Revision})
		}
	}
	node, err := l.nodes(first.Node, first.Generation)
	if err == nil {
		callCtx, cancel := context.WithTimeout(ctx, sourceLeaseCallTimeout)
		_, err = node.ControlSources(callCtx, mediaplane.ControlSourcesInput{TenantID: first.TenantID.String(), EpisodeID: first.EpisodeID.String(), Controls: controls})
		cancel()
	}
	if err != nil && ctx.Err() == nil {
		failed[first.Node] = true
		slog.WarnContext(ctx, "Source lease renewal skipped a node", "event", "sfu.source_lease_node_failed", "node", first.Node, "error", err.Error())
	}
}

// announcePass tells every node that did not fail that the pass was complete. A node that cannot be
// told keeps its leases as if the API were silent, which the next pass corrects, and readiness
// probes already report a node that is down.
func (l SourceLeases) announcePass(ctx context.Context, failed map[string]bool) {
	var wg sync.WaitGroup
	for _, node := range l.fleet() {
		if failed[node.NodeID()] {
			continue
		}
		wg.Go(func() {
			callCtx, cancel := context.WithTimeout(ctx, sourceLeaseCallTimeout)
			defer cancel()
			if err := node.LeasePass(callCtx); err != nil && !errors.Is(err, mediaplane.ErrUnsupportedOperation) {
				slog.DebugContext(ctx, "Source lease pass did not reach a node", "event", "sfu.source_lease_pass_failed", "node", node.NodeID(), "error", err.Error())
			}
		})
	}
	wg.Wait()
}

func sameEpisode(a, b SourceGrant) bool {
	return a.TenantID == b.TenantID && a.EpisodeID == b.EpisodeID && a.Node == b.Node
}
