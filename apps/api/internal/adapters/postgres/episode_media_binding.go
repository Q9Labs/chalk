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

// newEpisodePolicies is what a new Episode freezes or is placed by. It is read in the creating transaction.
type newEpisodePolicies struct {
	artifact sqlc.LockTenantArtifactPolicyForShareRow
	media    sqlc.LockTenantMediaPolicyForEpisodeRow
	// paused is read under a share lock like the Tenant policies: a flip waits for Episodes being created, and every
	// Episode created after it commits sees it.
	paused bool
	// booked sizes the class by its booking.
	booked int32
}

func lockNewEpisodePolicies(ctx context.Context, tx pgx.Tx, tenantID, spaceID utilities.ID) (newEpisodePolicies, error) {
	var policies newEpisodePolicies
	err := pipeline(ctx, tx,
		func(db sqlc.DBTX) (err error) {
			policies.artifact, err = sqlc.New(db).LockTenantArtifactPolicyForShare(ctx, uuid(tenantID))
			return err
		},
		func(db sqlc.DBTX) (err error) {
			policies.media, err = sqlc.New(db).LockTenantMediaPolicyForEpisode(ctx, uuid(tenantID))
			return err
		},
		func(db sqlc.DBTX) (err error) {
			policies.paused, err = sqlc.New(db).LockMediaPlaneKillSwitchForEpisode(ctx)
			return err
		},
		func(db sqlc.DBTX) (err error) {
			policies.booked, err = sqlc.New(db).ReadSFUPlacementBookedSize(ctx, sqlc.ReadSFUPlacementBookedSizeParams{
				TenantID: uuid(tenantID), SpaceID: uuid(spaceID), ObservedAt: timestamptzValue(time.Now()),
				LookaheadSeconds: sfufleet.Lookahead.Seconds(),
			})
			return err
		},
	)
	if err != nil {
		return newEpisodePolicies{}, fmt.Errorf("lock new Episode policies: %w", err)
	}
	return policies, nil
}

func (r EpisodeLifecycleRepository) resolveEpisodeMediaBinding(ctx context.Context, queries *sqlc.Queries, tenantID utilities.ID, policies newEpisodePolicies, space sqlc.Space, clients mediaplane.ClientProviders, episodeID utilities.ID) ([]byte, error) {
	if r.mediaBindingResolver == nil {
		return []byte("null"), nil
	}
	tenant := tenants.Tenant{
		ID:                        tenantID,
		DefaultMediaPlane:         nullableText(policies.media.DefaultMediaPlane),
		DefaultMediaPlaneApproved: policies.media.DefaultMediaPlaneApproved,
		MediaPlaneProviderConfig:  json.RawMessage(policies.media.MediaPlaneProviderConfig),
	}
	request := mediaplane.PlacementRequest{TenantID: tenantID.String(), EpisodeID: episodeID.String(), Expected: int(policies.booked), Country: mediaplane.CallerCountry(ctx)}
	binding, err := r.mediaBindingResolver.ResolveBinding(spaces.WithNewEpisodesPaused(ctx, policies.paused), tenant, mapSpace(space), clients, request)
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
