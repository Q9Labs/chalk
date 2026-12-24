package mediaplaneproviders

import (
	"context"
	"fmt"
	"log/slog"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/spaces"
	"github.com/q9labs/chalk/apps/api/internal/tenants"
)

// ResolveBinding freezes the Chalk SFU placement for a new Episode, sized for the class the
// request expects. A deployment without media, or a Tenant with media disabled, creates an
// unbound Episode.
func (r Registry) ResolveBinding(ctx context.Context, tenant tenants.Tenant, space spaces.Space, clients mediaplane.ClientProviders, request mediaplane.PlacementRequest) (*mediaplane.Binding, error) {
	if !r.hasMedia(tenant) {
		return nil, nil
	}
	if err := r.RefuseClient(ctx, tenant, space, clients); err != nil {
		return nil, err
	}
	paused, err := r.rollout.Paused(ctx)
	if err != nil {
		return nil, fmt.Errorf("read the new-Episode switch: %w", err)
	}
	if paused {
		return nil, fmt.Errorf("%w: new Episodes are paused", mediaplane.ErrPlaneUnavailable)
	}
	placement, room := r.chalk.Place(request)
	if r.telemetry != nil {
		r.telemetry.RecordPlacement(ctx, mediaplane.ProviderChalkSFU, placement.Reason)
	}
	if placement.Short {
		// No node had room for the class at its expected size, so it starts where its first join
		// fits. The window controller sizes the fleet from the live class's expected size.
		slog.WarnContext(ctx, "chalk sfu placed a class where only its first join fits", "event", "chalk_sfu.placement_short",
			"node", placement.Node, "expected", placement.Expected)
	}
	if !room {
		if request.Node != "" {
			return nil, placement.OperatorNodeRefusal(request.Node)
		}
		return nil, placement.Refusal()
	}
	// The region beside the caller's country shows how often a call lands near its first person.
	slog.InfoContext(ctx, "chalk sfu placed an episode", "event", "chalk_sfu.placed", "episode_id", request.EpisodeID,
		"tenant_id", request.TenantID, "node", placement.Node, "sfu_region", placement.Region, "caller_country", request.Country,
		"expected", placement.Expected, "short", placement.Short, "operator_node", request.Node != "")
	binding, err := r.DeploymentBinding()
	if err != nil {
		return nil, err
	}
	binding, err = binding.Placed(placement)
	if err != nil {
		return nil, err
	}
	return &binding, nil
}

func (r Registry) hasMedia(tenant tenants.Tenant) bool {
	return r.chalk != nil && mediaplane.TenantMediaEnabled(tenant.MediaPlaneProviderConfig)
}

func (r Registry) RefuseClient(_ context.Context, tenant tenants.Tenant, _ spaces.Space, clients mediaplane.ClientProviders) error {
	if r.hasMedia(tenant) && !clients.Runs(mediaplane.ProviderChalkSFU) {
		return mediaplane.ErrClientUnsupported
	}
	return nil
}
