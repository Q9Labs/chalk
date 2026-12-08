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

// placementDemandSource is a resolver that places on a Chalk SFU pool and so wants the booked size
// of the call it places. ApplicationID names the pool's window nodes.
type placementDemandSource interface {
	PlacementApplicationID() string
}

const (
	// placementHold is how long after a booked class starts placement keeps room for its roster to join.
	placementHold = 15 * time.Minute
	// placementStartingWindow is how long a booting window node makes a class that fits nowhere wait.
	// A window node answers within about a minute of its request, and a caller retries a refusal for
	// about as long, so a node slower than this lets the class start short instead of refusing it.
	placementStartingWindow = 90 * time.Second
)

// readPlacementDemand reads, in the creating transaction, the booked roster of the class starting
// now in this Space, the rosters still due on booked calls placed recently, and the window nodes
// booting. Without a pool it reads nothing.
func (r EpisodeLifecycleRepository) readPlacementDemand(ctx context.Context, queries *sqlc.Queries, tenantID, episodeID utilities.ID, space sqlc.Space) (mediaplane.PlacementDemand, error) {
	source, ok := r.mediaBindingResolver.(placementDemandSource)
	if !ok || source.PlacementApplicationID() == "" {
		return mediaplane.PlacementDemand{}, nil
	}
	now := time.Now().UTC()
	lookahead := sfufleet.Lookahead.Seconds()
	read, err := queries.ReadSFUPlacementDemand(ctx, sqlc.ReadSFUPlacementDemandParams{
		TenantID: uuid(tenantID), SpaceID: space.ID, LookaheadSeconds: lookahead, ObservedAt: timestamptz(&now),
		ApplicationID: source.PlacementApplicationID(), StartingSeconds: placementStartingWindow.Seconds(),
	})
	if err != nil {
		return mediaplane.PlacementDemand{}, fmt.Errorf("read placement demand: %w", err)
	}
	rows, err := queries.ListSFUPlacementPromises(ctx, sqlc.ListSFUPlacementPromisesParams{
		LookaheadSeconds: lookahead, Provider: mediaplane.ProviderChalkSFU.SettingName(),
		HoldSeconds: placementHold.Seconds(), ObservedAt: timestamptz(&now),
	})
	if err != nil {
		return mediaplane.PlacementDemand{}, fmt.Errorf("read placement promises: %w", err)
	}
	demand := mediaplane.PlacementDemand{EpisodeID: episodeID.String(), Expected: int(read.Expected), StartingWindowNodes: int(read.StartingWindowNodes)}
	for _, row := range rows {
		demand.Promises = append(demand.Promises, mediaplane.PlacementPromise{
			EpisodeID: utilities.IDFromBytes(row.EpisodeID.Bytes).String(), Node: row.Node, Expected: int(row.Expected), Live: int(row.Live),
		})
	}
	return demand, nil
}

func (r EpisodeLifecycleRepository) resolveEpisodeMediaBinding(ctx context.Context, queries *sqlc.Queries, tenantID, episodeID utilities.ID, space sqlc.Space, clients mediaplane.ClientProviders) ([]byte, error) {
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
	demand, err := r.readPlacementDemand(ctx, queries, tenantID, episodeID, space)
	if err != nil {
		return nil, err
	}
	ctx = mediaplane.WithPlacementDemand(spaces.WithNewEpisodesPaused(ctx, paused), demand)
	binding, err := r.mediaBindingResolver.ResolveBinding(ctx, tenant, mapSpace(space), clients)
	if err != nil {
		return nil, err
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
