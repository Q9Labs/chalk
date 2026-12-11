package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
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
	// The class is sized by its booking, read in this transaction like the policy above, else by
	// its Space's size tier.
	booked, err := queries.ReadSFUPlacementBookedSize(ctx, sqlc.ReadSFUPlacementBookedSizeParams{
		TenantID: uuid(tenantID), SpaceID: space.ID, ObservedAt: timestamptzValue(time.Now()),
		LookaheadSeconds: sfufleet.Lookahead.Seconds(),
	})
	if err != nil {
		return nil, fmt.Errorf("read the booked class size: %w", err)
	}
	expected := mediaplane.ExpectedParticipants(int(booked), nullableSizeTier(space.ExpectedSizeTier))
	request := mediaplane.PlacementRequest{TenantID: tenantID.String(), EpisodeID: episodeID.String(), Expected: expected}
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

// pendingDemandTimeout bounds recording a refused class, which runs after the request's own transaction failed.
const pendingDemandTimeout = 2 * time.Second

// withRefusedSFUDemand records a class the Chalk SFU refused for room, so the window controller packs it: a refusal
// leaves no Episode, and without this row the controller never sees the class it should open a node for. It returns
// err unchanged. Recording is best effort: a failure is logged and the caller still gets the refusal.
func (r EpisodeLifecycleRepository) withRefusedSFUDemand(ctx context.Context, tenantID, spaceID utilities.ID, err error) error {
	if !errors.Is(err, mediaplane.ErrPlacementRefused) {
		return err
	}
	record, cancel := context.WithTimeout(context.WithoutCancel(ctx), pendingDemandTimeout)
	defer cancel()
	recordErr := r.transaction(record, func(queries *sqlc.Queries, _ pgx.Tx) error {
		booked, err := queries.ReadSFUPlacementBookedSize(record, sqlc.ReadSFUPlacementBookedSizeParams{
			TenantID: uuid(tenantID), SpaceID: uuid(spaceID), ObservedAt: timestamptzValue(time.Now()), LookaheadSeconds: sfufleet.Lookahead.Seconds(),
		})
		if err != nil {
			return err
		}
		space, err := queries.GetTenantSpace(record, sqlc.GetTenantSpaceParams{TenantID: uuid(tenantID), ID: uuid(spaceID)})
		if err != nil {
			return err
		}
		expected := mediaplane.ExpectedParticipants(int(booked), nullableSizeTier(space.ExpectedSizeTier))
		size := mediaplane.PlacementRequest{Expected: expected}.ExpectedSize()
		if err := queries.RecordSFUPendingDemand(record, sqlc.RecordSFUPendingDemandParams{TenantID: uuid(tenantID), SpaceID: uuid(spaceID), ExpectedSize: int32(min(size, 64))}); err != nil {
			return err
		}
		return queries.NotifySFUWindowDemand(record, sfufleet.DemandChannel)
	})
	if recordErr != nil {
		slog.WarnContext(ctx, "chalk sfu refused class not recorded for the window controller", "event", "chalk_sfu.pending_demand_unrecorded", "error", recordErr.Error())
	}
	return err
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
