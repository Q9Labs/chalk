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

// episodeMediaBinding is the binding a new Episode is created with. firstJoin holds its booked
// headcount when the placement is provisional, to be settled by its first device join (see
// recordFirstJoinPlacement).
type episodeMediaBinding struct {
	encoded   []byte
	firstJoin *int32
}

func (r EpisodeLifecycleRepository) resolveEpisodeMediaBinding(ctx context.Context, queries *sqlc.Queries, tenantID utilities.ID, space sqlc.Space, clients mediaplane.ClientProviders, episodeID utilities.ID) (episodeMediaBinding, error) {
	if r.mediaBindingResolver == nil {
		return episodeMediaBinding{encoded: []byte("null")}, nil
	}
	policy, err := queries.LockTenantMediaPolicyForEpisode(ctx, uuid(tenantID))
	if err != nil {
		return episodeMediaBinding{}, err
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
		return episodeMediaBinding{}, err
	}
	// The class is sized by its booking, read in this transaction like the policy above.
	booked, err := queries.ReadSFUPlacementBookedSize(ctx, sqlc.ReadSFUPlacementBookedSizeParams{
		TenantID: uuid(tenantID), SpaceID: space.ID, ObservedAt: timestamptzValue(time.Now()),
		LookaheadSeconds: sfufleet.Lookahead.Seconds(),
	})
	if err != nil {
		return episodeMediaBinding{}, fmt.Errorf("read the booked class size: %w", err)
	}
	request := mediaplane.PlacementRequest{TenantID: tenantID.String(), EpisodeID: episodeID.String(), Expected: int(booked), Country: mediaplane.CallerCountry(ctx)}
	binding, err := r.mediaBindingResolver.ResolveBinding(spaces.WithNewEpisodesPaused(ctx, paused), tenant, mapSpace(space), clients, request)
	if err != nil {
		return episodeMediaBinding{}, err
	}
	result := episodeMediaBinding{}
	if binding != nil {
		if err := queries.NotifySFUWindowDemand(ctx, sfufleet.DemandChannel); err != nil {
			return episodeMediaBinding{}, err
		}
		if binding.Is(mediaplane.ProviderChalkSFU) && binding.Node != "" && mediaplane.PlacedAtFirstJoin(ctx) {
			result.firstJoin = &booked
		}
	}
	result.encoded, err = json.Marshal(binding)
	return result, err
}

// createBoundEpisode creates the Episode with its media binding and, in the same transaction, marks
// a provisional placement for its first device join (see mediaplane.PlacedAtFirstJoin).
func createBoundEpisode(ctx context.Context, queries *sqlc.Queries, params sqlc.CreateLifecycleEpisodeParams, binding episodeMediaBinding) (sqlc.Episode, error) {
	params.MediaPlaneBinding = binding.encoded
	episode, err := queries.CreateLifecycleEpisode(ctx, params)
	if err != nil || binding.firstJoin == nil {
		return episode, err
	}
	if err := queries.RecordEpisodeFirstJoinPlacement(ctx, sqlc.RecordEpisodeFirstJoinPlacementParams{
		EpisodeID: episode.ID, TenantID: episode.TenantID, Booked: *binding.firstJoin,
	}); err != nil {
		return sqlc.Episode{}, fmt.Errorf("mark the Episode's placement for its first join: %w", err)
	}
	return episode, nil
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
		size := mediaplane.PlacementRequest{Expected: int(booked)}.ExpectedSize()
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
