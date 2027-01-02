package sfufleet

import (
	"context"
	"errors"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// demandNodes counts the live nodes that demand opened, the ones MaxNodes bounds.
func demandNodes(nodes []Node) int {
	count := 0
	for _, node := range nodes {
		if !node.Standing {
			count++
		}
	}
	return count
}

// create launches a node shaped like node (its Region and Standing; the ID is new) while fewer than maxNodes of its
// kind are live. held says whether the node's reservation still holds a slot: always after a create that may have
// launched it, never after one the provider refused and the journal forgot.
func (r *Reconciler) create(ctx context.Context, node Node, maxNodes int) (held bool, err error) {
	suffix, err := utilities.NewID()
	if err != nil {
		return false, err
	}
	id := mediaplane.WindowNodePrefix + suffix.String()
	node.ID, node.Phase = id, Starting
	if err := r.store.Reserve(ctx, r.policy.Application, node, maxNodes); err != nil {
		return false, err
	}
	// DO has no idempotency key on create. Never send a second create for this
	// name, even if the first response timed out. A returned or observed
	// provider ID is confirmed by Inspect before the node is used. An
	// unresolved intent stays charged to the cap.
	providerID, pending, err := r.provider.Create(ctx, id, node.Region)
	// Record the outcome even when the create used up the pass's deadline: a reservation left for a launch that was
	// never sent would hold a slot under MaxNodes and charge node time until an operator removed it.
	record, cancel := context.WithTimeout(context.WithoutCancel(ctx), journalTimeout)
	defer cancel()
	if !pending {
		forgetErr := r.store.ForgetIntent(record, id)
		return forgetErr != nil, errors.Join(err, forgetErr)
	}
	if providerID > 0 {
		node.ProviderID = providerID
		return true, errors.Join(err, r.store.Save(record, id, Starting, node))
	}
	return true, err
}
