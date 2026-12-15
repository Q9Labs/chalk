package sfufleet

import (
	"context"
	"errors"
	"log/slog"
	"time"
)

func (r *Reconciler) advanceStart(ctx context.Context, node Node, now time.Time) error {
	if node.ProviderID == 0 || !node.Address.IsValid() {
		next, pause, err := r.identifyStartingDroplet(ctx, node, now)
		if pause || err != nil {
			return err
		}
		node = next
	}
	if node.ProviderID != 0 && (r.policy.Retire || now.Sub(node.CreatedAt) >= bootstrapLimit) {
		if !r.policy.Retire {
			r.log.WarnContext(ctx, "SFU window node never became ready", "event", "sfu_window.boot_timeout", "node", node.ID,
				"address_known", node.Address.IsValid(), "age", now.Sub(node.CreatedAt).Round(time.Second).String())
		}
		// A node that never served cannot have a binding or media session.
		return r.transition(ctx, node, Deleting)
	}
	if !node.Address.IsValid() {
		return nil
	}
	found, err := r.ownsAddress(ctx, node)
	if err != nil {
		return err
	}
	if !found {
		return r.transition(ctx, node, Deleted)
	}
	// The SFU answers /readyz only once it has started. Until bootstrapLimit a failed probe means the node is still
	// booting, not a failed pass; the boot timeout above says when one never answers.
	health, err := r.control.Observe(ctx, node.Address)
	if err != nil || !health.readyForFirstBinding() {
		return nil
	}
	return r.transition(ctx, node, Serving)
}

func (h Health) online() bool {
	return h.Admission && !h.Draining
}

func (h Health) readyForFirstBinding() bool {
	return h.Admission && !h.Draining && h.Allocations == 0 && h.CleanupDebt == 0
}

// identifyStartingDroplet records the provider ID and, once the Droplet is active, its address, and returns the node
// as journaled. It pauses further startup checks while the provider has not confirmed the launch, or when it fails.
// A newly recorded address is probed in the same pass, so a node that boots fast serves without waiting a pass.
func (r *Reconciler) identifyStartingDroplet(ctx context.Context, node Node, now time.Time) (next Node, pause bool, err error) {
	droplet, found, err := r.lookupStartingDroplet(ctx, node)
	if err != nil {
		return node, true, err
	}
	if !found {
		return node, true, r.startingDropletMissing(ctx, node, now)
	}
	if node.ProviderID != 0 && node.ProviderID != droplet.ID {
		return node, true, errors.New("SFU window provider ID changed")
	}
	next = node
	next.ProviderID = droplet.ID
	if droplet.Outdated {
		return node, true, r.transition(ctx, next, Deleting)
	}
	if droplet.Active {
		next.Address = droplet.Address
	}
	if next != node {
		if err := r.store.Save(ctx, node.ID, Starting, next); err != nil {
			return node, true, err
		}
	}
	return next, false, nil
}

// lookupStartingDroplet finds a starting node's Droplet by name until its provider ID is known, and always confirms
// it by ID, so only the Droplet that ID names is used.
func (r *Reconciler) lookupStartingDroplet(ctx context.Context, node Node) (Droplet, bool, error) {
	if node.ProviderID != 0 {
		return r.provider.Inspect(ctx, node.ID, node.ProviderID)
	}
	droplet, found, err := r.provider.Observe(ctx, node.ID)
	if err != nil || !found {
		return droplet, found, err
	}
	return r.provider.Inspect(ctx, node.ID, droplet.ID)
}

// startingDropletMissing records a confirmed Droplet that is gone, and says when a create never reached the provider.
func (r *Reconciler) startingDropletMissing(ctx context.Context, node Node, now time.Time) error {
	if node.ProviderID != 0 && now.Sub(node.CreatedAt) >= minimumUptime {
		return r.transition(ctx, node, Deleted)
	}
	if now.Sub(node.CreatedAt) >= bootstrapLimit {
		return errors.New("SFU window create has no provider confirmation; inspect the reserved intent")
	}
	return nil
}

func (r *Reconciler) advanceDrain(ctx context.Context, node Node, now time.Time, needCapacity bool) (bool, error) {
	health, found, err := r.observeNode(ctx, node, now)
	r.remember(node.ID, health, err, now)
	if err == nil && !found {
		return false, r.transition(ctx, node, Deleted)
	}
	if err != nil {
		return false, errors.Join(err, r.clearEmpty(ctx, node))
	}
	if needCapacity && health.Admission {
		if health.Draining {
			if err := r.setDrain(ctx, node, health, false); err != nil {
				return false, err
			}
		}
		if err := r.transition(ctx, node, Serving); err != nil {
			return false, err
		}
		r.log.InfoContext(ctx, "SFU window node reopened", "event", "sfu_window.reopen", "node", node.ID,
			"node_revision", health.Revision, "controller_revision", health.ControllerRevision, "allocations", health.Allocations)
		return true, nil
	}
	return false, r.finishDrain(ctx, node, health, now)
}

func (r *Reconciler) finishDrain(ctx context.Context, node Node, health Health, now time.Time) error {
	// The journal fence already blocks new Episode bindings. Keep SFU media
	// admission open until existing Episodes end, including those whose first
	// participant has not joined yet. No new binding can race this check.
	unbound, err := r.store.Unbound(ctx, node.ID)
	if err != nil || !unbound {
		return errors.Join(err, r.clearEmpty(ctx, node))
	}
	if !health.Draining {
		return errors.Join(r.clearEmpty(ctx, node), r.setDrain(ctx, node, health, true))
	}
	if health.Allocations != 0 || health.CleanupDebt != 0 || health.Incarnation == "" {
		return r.clearEmpty(ctx, node)
	}
	if node.EmptySince.IsZero() || node.EmptyIncarnation != health.Incarnation {
		node.EmptySince = now
		node.EmptyIncarnation = health.Incarnation
		return r.store.Save(ctx, node.ID, Draining, node)
	}
	if now.Sub(node.EmptySince) < ReconcileEvery {
		return nil
	}
	return r.transition(ctx, node, Deleting)
}

func (r *Reconciler) clearEmpty(ctx context.Context, node Node) error {
	if node.EmptySince.IsZero() {
		return nil
	}
	node.EmptySince, node.EmptyIncarnation = time.Time{}, ""
	return r.store.Save(ctx, node.ID, Draining, node)
}

// drain closes a serving node to new Episodes and says why in one line: the node, the build it runs, the build
// this controller makes nodes at, and the reason. Its live Episodes stay until they end. An incompatible node is a
// warning, because the fleet is running a build the controller did not ask for; a node the plan no longer needs is not.
func (r *Reconciler) drain(ctx context.Context, node Node, reason string, health Health) error {
	if err := r.transition(ctx, node, Draining); err != nil {
		return err
	}
	level := slog.LevelWarn
	if reason == DrainExcess || reason == DrainReplaced {
		level = slog.LevelInfo
	}
	r.log.Log(ctx, level, "SFU window node draining", "event", "sfu_window.drain", "node", node.ID, "reason", reason,
		"standing", node.Standing, "region", node.Region, "node_revision", health.Revision, "controller_revision", health.ControllerRevision, "allocations", health.Allocations)
	return nil
}

func (r *Reconciler) transition(ctx context.Context, node Node, next Phase) error {
	from := node.Phase
	node.Phase, node.EmptySince, node.EmptyIncarnation = next, time.Time{}, ""
	return r.store.Save(ctx, node.ID, from, node)
}

func (r *Reconciler) delete(ctx context.Context, node Node) error {
	unbound, err := r.store.Unbound(ctx, node.ID)
	if err != nil {
		return err
	}
	if !unbound || node.ProviderID <= 0 {
		return errors.New("SFU window deletion blocked by live binding or missing provider ID")
	}
	if err := r.provider.Destroy(ctx, node.ID, node.ProviderID); err != nil {
		return err
	}
	_, found, err := r.provider.Inspect(ctx, node.ID, node.ProviderID)
	if err != nil || found {
		return err
	}
	return r.transition(ctx, node, Deleted)
}
