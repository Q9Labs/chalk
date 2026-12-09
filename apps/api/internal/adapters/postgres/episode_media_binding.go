package postgres

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/adapters/postgres/sqlc"
	"github.com/q9labs/chalk/apps/api/internal/episodes"
	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/sfufleet"
	"github.com/q9labs/chalk/apps/api/internal/spaces"
	"github.com/q9labs/chalk/apps/api/internal/tenants"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

func (r EpisodeLifecycleRepository) resolveEpisodeMediaBinding(ctx context.Context, queries *sqlc.Queries, tenantID utilities.ID, space sqlc.Space, clients mediaplane.ClientProviders, episodeID utilities.ID) ([]byte, error) {
	if r.mediaBindingResolver == nil {
		return []byte("null"), nil
	}
	policy, err := queries.LockTenantMediaPolicyForEpisode(ctx, uuid(tenantID))
	if err != nil {
		return nil, err
	}
	tenant := tenants.Tenant{
		ID:                        tenantID,
		DefaultMediaPlane:         nullableText(policy.DefaultMediaPlane),
		DefaultMediaPlaneApproved: policy.DefaultMediaPlaneApproved,
		MediaPlaneProviderConfig:  json.RawMessage(policy.MediaPlaneProviderConfig),
	}
	// The switch is read in this transaction, under a share lock like the Tenant policy: a flip
	// waits for Episodes being created, and every Episode created after it commits sees it.
	paused, err := queries.LockMediaPlaneKillSwitchForEpisode(ctx)
	if err != nil {
		return nil, err
	}
	// The class is sized by its booking, read in this transaction like the policy above.
	booked, err := queries.ReadSFUPlacementBookedSize(ctx, sqlc.ReadSFUPlacementBookedSizeParams{
		TenantID: uuid(tenantID), SpaceID: space.ID, ObservedAt: timestamptzValue(time.Now()),
		LookaheadSeconds: sfufleet.Lookahead.Seconds(),
	})
	if err != nil {
		return nil, fmt.Errorf("read the booked class size: %w", err)
	}
	request := mediaplane.PlacementRequest{TenantID: tenantID.String(), EpisodeID: episodeID.String(), Expected: int(booked)}
	binding, err := r.mediaBindingResolver.ResolveBinding(spaces.WithNewEpisodesPaused(ctx, paused), tenant, mapSpace(space), clients, request)
	if err != nil {
		return nil, err
	}
	if binding != nil {
		if err := queries.NotifySFUWindowDemand(ctx, sfufleet.DemandChannel); err != nil {
			return nil, err
		}
	}
	return json.Marshal(binding)
}

// Compare an active Episode’s stored binding with the joining SDK’s capability.
func requireClientRunsBinding(episode episodes.Episode, clients mediaplane.ClientProviders) error {
	binding, _, err := episode.MediaPlaneBinding()
	if err != nil {
		return err
	}
	if binding == nil {
		return nil
	}
	if !binding.Is(mediaplane.ProviderChalkSFU) {
		return mediaplane.ErrPlaneUnavailable
	}
	if !clients.Runs(mediaplane.ProviderChalkSFU) {
		return mediaplane.ErrClientUnsupported
	}
	return nil
}

var _ episodes.PublicJoinRepository = EpisodeLifecycleRepository{}
